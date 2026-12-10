-- ============================================================
-- Migration: 20261127120000_live_presence_and_attendance_tracking.sql
-- Description:
--   1. Enhance clinic_attendance with check_in_at and tighten RLS so
--      doctors/staff only see their own attendance while owners see
--      their clinic team's attendance.
--   2. Add clinic_member_presence (one active state per member per clinic)
--      and clinic_presence_intervals (server-timestamped closed intervals
--      split across clinic-timezone midnights).
--   3. Add atomic transition_member_presence RPC with advisory locking,
--      valid transition enforcement, automatic first-Available check-in,
--      midnight interval splitting, and doctor_profiles sync.
-- ============================================================

BEGIN;

-- 1. Enhance clinic_attendance with check_in_at
ALTER TABLE public.clinic_attendance
  ADD COLUMN IF NOT EXISTS check_in_at timestamptz;

-- Ensure clinic reassignment is blocked on clinic_attendance
DROP TRIGGER IF EXISTS prevent_clinic_reassignment ON public.clinic_attendance;
CREATE TRIGGER prevent_clinic_reassignment
  BEFORE UPDATE OF clinic_id ON public.clinic_attendance
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_clinic_reassignment();

-- Tighten clinic_attendance SELECT policy:
-- Owners view all clinic members' attendance; Doctors/Staff view only their own;
-- Platform admins retain read access.
DROP POLICY IF EXISTS "clinic_attendance_select" ON public.clinic_attendance;
CREATE POLICY "clinic_attendance_select"
  ON public.clinic_attendance
  FOR SELECT TO authenticated
  USING (
    private.has_clinic_role(clinic_id, ARRAY['OWNER']::public.member_role[])
    OR (
      user_id = (SELECT auth.uid())
      AND private.has_clinic_role(clinic_id, ARRAY['DOCTOR', 'STAFF']::public.member_role[])
    )
    OR private.is_platform_admin()
  );

-- Operational clinic restrictive guards for clinic_attendance writes
DROP POLICY IF EXISTS "clinic_attendance_operational_insert" ON public.clinic_attendance;
CREATE POLICY "clinic_attendance_operational_insert"
  ON public.clinic_attendance
  AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (private.is_platform_admin() OR public.clinic_is_operational(clinic_id));

DROP POLICY IF EXISTS "clinic_attendance_operational_update" ON public.clinic_attendance;
CREATE POLICY "clinic_attendance_operational_update"
  ON public.clinic_attendance
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (private.is_platform_admin() OR public.clinic_is_operational(clinic_id))
  WITH CHECK (private.is_platform_admin() OR public.clinic_is_operational(clinic_id));

DROP POLICY IF EXISTS "clinic_attendance_operational_delete" ON public.clinic_attendance;
CREATE POLICY "clinic_attendance_operational_delete"
  ON public.clinic_attendance
  AS RESTRICTIVE FOR DELETE TO authenticated
  USING (private.is_platform_admin() OR public.clinic_is_operational(clinic_id));

-- 2. Active member presence state (1 row per member per clinic)
CREATE TABLE IF NOT EXISTS public.clinic_member_presence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id uuid NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  role public.member_role NOT NULL CHECK (role IN ('DOCTOR', 'STAFF')),
  status text NOT NULL DEFAULT 'AWAY' CHECK (status IN ('AVAILABLE', 'BUSY', 'AWAY')),
  status_started_at timestamptz NOT NULL DEFAULT now(),
  clinic_date date NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_clinic_member_presence UNIQUE (clinic_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_clinic_member_presence_clinic_date
  ON public.clinic_member_presence (clinic_id, clinic_date);

DROP TRIGGER IF EXISTS tr_clinic_member_presence_updated_at ON public.clinic_member_presence;
CREATE TRIGGER tr_clinic_member_presence_updated_at
  BEFORE UPDATE ON public.clinic_member_presence
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS prevent_clinic_reassignment ON public.clinic_member_presence;
CREATE TRIGGER prevent_clinic_reassignment
  BEFORE UPDATE OF clinic_id ON public.clinic_member_presence
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_clinic_reassignment();

ALTER TABLE public.clinic_member_presence ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.clinic_member_presence FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.clinic_member_presence TO authenticated;
GRANT ALL ON public.clinic_member_presence TO service_role;

DROP POLICY IF EXISTS "clinic_member_presence_select" ON public.clinic_member_presence;
CREATE POLICY "clinic_member_presence_select"
  ON public.clinic_member_presence
  FOR SELECT TO authenticated
  USING (
    private.has_clinic_role(clinic_id, ARRAY['OWNER']::public.member_role[])
    OR (
      user_id = (SELECT auth.uid())
      AND private.has_clinic_role(clinic_id, ARRAY['DOCTOR', 'STAFF']::public.member_role[])
    )
    OR private.is_platform_admin()
  );

-- 3. Presence intervals (server-timestamped, split at clinic-timezone midnight)
CREATE TABLE IF NOT EXISTS public.clinic_presence_intervals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id uuid NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  role public.member_role NOT NULL CHECK (role IN ('DOCTOR', 'STAFF')),
  clinic_date date NOT NULL,
  status text NOT NULL CHECK (status IN ('AVAILABLE', 'BUSY', 'AWAY')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  duration_seconds integer NOT NULL CHECK (duration_seconds >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_presence_interval_order CHECK (ended_at >= started_at)
);

CREATE INDEX IF NOT EXISTS idx_clinic_presence_intervals_lookup
  ON public.clinic_presence_intervals (clinic_id, clinic_date, user_id);

DROP TRIGGER IF EXISTS prevent_clinic_reassignment ON public.clinic_presence_intervals;
CREATE TRIGGER prevent_clinic_reassignment
  BEFORE UPDATE OF clinic_id ON public.clinic_presence_intervals
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_clinic_reassignment();

ALTER TABLE public.clinic_presence_intervals ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.clinic_presence_intervals FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.clinic_presence_intervals TO authenticated;
GRANT ALL ON public.clinic_presence_intervals TO service_role;

DROP POLICY IF EXISTS "clinic_presence_intervals_select" ON public.clinic_presence_intervals;
CREATE POLICY "clinic_presence_intervals_select"
  ON public.clinic_presence_intervals
  FOR SELECT TO authenticated
  USING (
    private.has_clinic_role(clinic_id, ARRAY['OWNER']::public.member_role[])
    OR (
      user_id = (SELECT auth.uid())
      AND private.has_clinic_role(clinic_id, ARRAY['DOCTOR', 'STAFF']::public.member_role[])
    )
    OR private.is_platform_admin()
  );

-- 4. Private helper to split an interval across clinic-timezone midnights
CREATE OR REPLACE FUNCTION private.record_presence_interval_split(
  p_clinic_id uuid,
  p_user_id uuid,
  p_role public.member_role,
  p_status text,
  p_started_at timestamptz,
  p_ended_at timestamptz,
  p_timezone text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_start_date date;
  v_end_date date;
  v_day date;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_seg_start timestamptz;
  v_seg_end timestamptz;
  v_secs integer;
BEGIN
  IF p_ended_at <= p_started_at THEN
    RETURN;
  END IF;

  v_start_date := (p_started_at AT TIME ZONE p_timezone)::date;
  v_end_date := (p_ended_at AT TIME ZONE p_timezone)::date;
  v_day := v_start_date;

  WHILE v_day <= v_end_date LOOP
    v_day_start := (v_day::timestamp AT TIME ZONE p_timezone);
    v_day_end := ((v_day + 1)::timestamp AT TIME ZONE p_timezone);
    v_seg_start := GREATEST(p_started_at, v_day_start);
    v_seg_end := LEAST(p_ended_at, v_day_end);

    IF v_seg_end > v_seg_start THEN
      v_secs := GREATEST(0, ROUND(EXTRACT(EPOCH FROM (v_seg_end - v_seg_start)))::integer);
      INSERT INTO public.clinic_presence_intervals (
        clinic_id, user_id, role, clinic_date, status, started_at, ended_at, duration_seconds
      ) VALUES (
        p_clinic_id, p_user_id, p_role, v_day, p_status, v_seg_start, v_seg_end, v_secs
      );
    END IF;

    v_day := v_day + 1;
  END LOOP;
END;
$fn$;

REVOKE ALL ON FUNCTION private.record_presence_interval_split(uuid, uuid, public.member_role, text, timestamptz, timestamptz, text) FROM PUBLIC, anon, authenticated;

-- 5. Atomic presence transition RPC
DROP FUNCTION IF EXISTS public.transition_member_presence(uuid, text, text);

CREATE OR REPLACE FUNCTION public.transition_member_presence(
  p_clinic_id uuid,
  p_expected_status text DEFAULT NULL,
  p_new_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_user uuid := auth.uid();
  v_role public.member_role;
  v_timezone text := 'Asia/Kolkata';
  v_now timestamptz;
  v_today date;
  v_today_start timestamptz;
  v_prev public.clinic_member_presence%ROWTYPE;
  v_prev_found boolean := false;
  v_prev_close_at timestamptz;
  v_effective_prev text := 'AWAY';
  v_doc public.doctor_profiles%ROWTYPE;
  v_doc_found boolean := false;
  v_has_leave boolean := false;
  v_next_avail jsonb;
  v_existing_att public.clinic_attendance%ROWTYPE;
  v_prev_att_reason text;
  v_prev_att_recorded_by uuid;
  v_attendance public.clinic_attendance%ROWTYPE;
  v_avail_secs integer := 0;
  v_busy_secs integer := 0;
  v_away_secs integer := 0;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not signed in.' USING ERRCODE = '42501';
  END IF;

  IF p_new_status IS NULL OR p_new_status NOT IN ('AVAILABLE', 'BUSY', 'AWAY') THEN
    RAISE EXCEPTION 'Invalid presence status.' USING ERRCODE = '22023';
  END IF;

  IF p_expected_status IS NOT NULL AND p_expected_status NOT IN ('AVAILABLE', 'BUSY', 'AWAY') THEN
    RAISE EXCEPTION 'Invalid expected presence status.' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = v_user
      AND p.status = 'ACTIVE'
      AND p.platform_role = 'USER'::public.platform_role
  ) THEN
    RAISE EXCEPTION 'Account is not active for clinic presence.' USING ERRCODE = '42501';
  END IF;

  SELECT cm.role INTO v_role
  FROM public.clinic_members cm
  WHERE cm.clinic_id = p_clinic_id
    AND cm.user_id = v_user
    AND cm.status = 'ACTIVE'::public.member_status
    AND cm.role IN ('DOCTOR'::public.member_role, 'STAFF'::public.member_role);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only active doctors and staff of this clinic can update presence.' USING ERRCODE = '42501';
  END IF;

  IF NOT public.clinic_is_operational(p_clinic_id) THEN
    RAISE EXCEPTION 'Clinic is not currently operational.' USING ERRCODE = '42501';
  END IF;

  -- Serialize concurrent presence transitions for this member in this clinic
  PERFORM pg_advisory_xact_lock(
    hashtextextended('careflow.presence:' || p_clinic_id::text || ':' || v_user::text, 0)
  );

  v_now := clock_timestamp();

  SELECT COALESCE(NULLIF(trim(c.timezone), ''), 'Asia/Kolkata')
  INTO v_timezone
  FROM public.clinics c
  WHERE c.id = p_clinic_id;

  v_today := (v_now AT TIME ZONE v_timezone)::date;
  v_today_start := (v_today::timestamp AT TIME ZONE v_timezone);

  -- Doctors with approved leave today cannot override presence
  IF v_role = 'DOCTOR'::public.member_role THEN
    SELECT * INTO v_doc
    FROM public.doctor_profiles dp
    WHERE dp.clinic_id = p_clinic_id
      AND dp.user_id = v_user
    FOR UPDATE;

    v_doc_found := FOUND;

    IF v_doc_found AND v_doc.availability IS NOT NULL AND jsonb_typeof(v_doc.availability -> 'leaves') = 'array' THEN
      SELECT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_doc.availability -> 'leaves') AS l
        WHERE l ->> 'date' = v_today::text
          AND l ->> 'status' = 'APPROVED'
      ) INTO v_has_leave;

      IF v_has_leave THEN
        RAISE EXCEPTION 'Approved leave is active for today and takes precedence over daily presence.' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  SELECT * INTO v_prev
  FROM public.clinic_member_presence cmp
  WHERE cmp.clinic_id = p_clinic_id
    AND cmp.user_id = v_user
  FOR UPDATE;

  v_prev_found := FOUND;

  -- Every new clinic day defaults to AWAY regardless of yesterday's status
  IF v_prev_found AND v_prev.clinic_date = v_today THEN
    v_effective_prev := v_prev.status;
  ELSE
    v_effective_prev := 'AWAY';
  END IF;

  IF p_expected_status IS NOT NULL AND p_expected_status <> v_effective_prev THEN
    RAISE EXCEPTION 'Presence status changed concurrently. Please retry.' USING ERRCODE = '40001';
  END IF;

  IF p_new_status = v_effective_prev THEN
    RAISE EXCEPTION 'Presence status is already %.', p_new_status USING ERRCODE = '22023';
  END IF;

  -- Enforce supported transitions:
  --   AWAY -> AVAILABLE
  --   AVAILABLE -> BUSY | AWAY
  --   BUSY -> AVAILABLE | AWAY
  IF v_effective_prev = 'AWAY' AND p_new_status <> 'AVAILABLE' THEN
    RAISE EXCEPTION 'Switch to Available first before changing to Busy.' USING ERRCODE = '22023';
  END IF;

  -- Close any prior interval:
  --   * If from an earlier clinic day:
  --       1. Close yesterday's session at that day's clinic-local midnight boundary so post-midnight time is never counted against yesterday.
  --       2. Since today began at clinic-local midnight (v_today_start) with effective status AWAY,
  --          close and persist the initial Away interval from v_today_start to v_now.
  --   * If member has no previous presence record:
  --       Close and persist the initial Away interval from clinic-local midnight (v_today_start) to v_now.
  --   * If from today:
  --       Close previous status interval from v_prev.status_started_at to v_now.
  IF v_prev_found THEN
    IF v_prev.clinic_date < v_today THEN
      v_prev_close_at := LEAST(v_now, ((v_prev.clinic_date + 1)::timestamp AT TIME ZONE v_timezone));
      PERFORM private.record_presence_interval_split(
        p_clinic_id,
        v_user,
        v_role,
        v_prev.status,
        v_prev.status_started_at,
        v_prev_close_at,
        v_timezone
      );

      IF v_now > v_today_start THEN
        PERFORM private.record_presence_interval_split(
          p_clinic_id,
          v_user,
          v_role,
          'AWAY',
          v_today_start,
          v_now,
          v_timezone
        );
      END IF;
    ELSE
      PERFORM private.record_presence_interval_split(
        p_clinic_id,
        v_user,
        v_role,
        v_prev.status,
        v_prev.status_started_at,
        v_now,
        v_timezone
      );
    END IF;
  ELSE
    IF v_now > v_today_start THEN
      PERFORM private.record_presence_interval_split(
        p_clinic_id,
        v_user,
        v_role,
        'AWAY',
        v_today_start,
        v_now,
        v_timezone
      );
    END IF;
  END IF;

  INSERT INTO public.clinic_member_presence (
    clinic_id, user_id, role, status, status_started_at, clinic_date, updated_at
  ) VALUES (
    p_clinic_id, v_user, v_role, p_new_status, v_now, v_today, v_now
  )
  ON CONFLICT (clinic_id, user_id) DO UPDATE
  SET
    role = EXCLUDED.role,
    status = EXCLUDED.status,
    status_started_at = EXCLUDED.status_started_at,
    clinic_date = EXCLUDED.clinic_date,
    updated_at = EXCLUDED.updated_at;

  -- Auto-mark Present on AWAY -> AVAILABLE (even if owner previously marked ABSENT; audit trail preserved)
  IF v_effective_prev = 'AWAY' AND p_new_status = 'AVAILABLE' THEN
    SELECT * INTO v_existing_att
    FROM public.clinic_attendance ca
    WHERE ca.clinic_id = p_clinic_id
      AND ca.user_id = v_user
      AND ca.date = v_today
    FOR UPDATE;

    IF NOT FOUND THEN
      INSERT INTO public.clinic_attendance (
        clinic_id, user_id, role, date, status, reason, recorded_by, check_in_at
      ) VALUES (
        p_clinic_id, v_user, v_role, v_today, 'PRESENT', NULL, v_user, v_now
      )
      RETURNING * INTO v_existing_att;

      INSERT INTO public.audit_logs (
        clinic_id, user_id, action, entity_type, entity_id, metadata
      ) VALUES (
        p_clinic_id,
        v_user,
        'ATTENDANCE_RECORDED',
        'clinic_attendance',
        v_existing_att.id,
        jsonb_build_object(
          'target_user_id', v_user,
          'role', v_role::text,
          'date', v_today::text,
          'status', 'PRESENT',
          'previous_status', NULL,
          'check_in_at', v_now,
          'source', 'PRESENCE_CHECK_IN',
          'is_correction', false
        )
      );
    ELSIF v_existing_att.status = 'ABSENT' THEN
      v_prev_att_reason := v_existing_att.reason;
      v_prev_att_recorded_by := v_existing_att.recorded_by;

      UPDATE public.clinic_attendance
      SET
        status = 'PRESENT',
        reason = NULL,
        recorded_by = v_user,
        check_in_at = COALESCE(public.clinic_attendance.check_in_at, v_now),
        updated_at = v_now
      WHERE id = v_existing_att.id
      RETURNING * INTO v_existing_att;

      INSERT INTO public.audit_logs (
        clinic_id, user_id, action, entity_type, entity_id, metadata
      ) VALUES (
        p_clinic_id,
        v_user,
        'ATTENDANCE_CORRECTED',
        'clinic_attendance',
        v_existing_att.id,
        jsonb_build_object(
          'target_user_id', v_user,
          'role', v_role::text,
          'date', v_today::text,
          'status', 'PRESENT',
          'previous_status', 'ABSENT',
          'previous_reason', v_prev_att_reason,
          'previous_recorded_by', v_prev_att_recorded_by,
          'check_in_at', v_existing_att.check_in_at,
          'source', 'PRESENCE_CHECK_IN',
          'is_correction', true
        )
      );
    ELSIF v_existing_att.check_in_at IS NULL THEN
      UPDATE public.clinic_attendance
      SET
        check_in_at = v_now,
        updated_at = v_now
      WHERE id = v_existing_att.id;
    END IF;
  END IF;

  -- Sync doctor daily override for appointment slot availability
  IF v_role = 'DOCTOR'::public.member_role AND v_doc_found THEN
    v_next_avail := COALESCE(v_doc.availability, '{}'::jsonb);
    IF jsonb_typeof(v_next_avail -> 'daily_overrides') <> 'object' OR (v_next_avail -> 'daily_overrides') IS NULL THEN
      v_next_avail := jsonb_set(v_next_avail, '{daily_overrides}', '{}'::jsonb, true);
    END IF;
    v_next_avail := jsonb_set(
      v_next_avail,
      ARRAY['daily_overrides', v_today::text],
      to_jsonb(p_new_status),
      true
    );

    UPDATE public.doctor_profiles
    SET availability = v_next_avail,
        updated_at = v_now
    WHERE id = v_doc.id;
  END IF;

  -- Audit log
  INSERT INTO public.audit_logs (
    clinic_id, user_id, action, entity_type, entity_id, metadata
  ) VALUES (
    p_clinic_id,
    v_user,
    'MEMBER_PRESENCE_CHANGED',
    'clinic_member_presence',
    v_user,
    jsonb_build_object(
      'role', v_role::text,
      'clinic_date', v_today::text,
      'from_status', v_effective_prev,
      'to_status', p_new_status,
      'transitioned_at', v_now
    )
  );

  SELECT * INTO v_attendance
  FROM public.clinic_attendance ca
  WHERE ca.clinic_id = p_clinic_id
    AND ca.user_id = v_user
    AND ca.date = v_today;

  SELECT
    COALESCE(SUM(CASE WHEN status = 'AVAILABLE' THEN duration_seconds ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN status = 'BUSY' THEN duration_seconds ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN status = 'AWAY' THEN duration_seconds ELSE 0 END), 0)
  INTO v_avail_secs, v_busy_secs, v_away_secs
  FROM public.clinic_presence_intervals
  WHERE clinic_id = p_clinic_id
    AND user_id = v_user
    AND clinic_date = v_today;

  RETURN jsonb_build_object(
    'clinic_id', p_clinic_id,
    'user_id', v_user,
    'role', v_role::text,
    'clinic_date', v_today::text,
    'timezone', v_timezone,
    'status', p_new_status,
    'previous_status', v_effective_prev,
    'status_started_at', v_now,
    'effective_started_at', GREATEST(v_now, v_today_start),
    'server_now', v_now,
    'available_seconds', v_avail_secs,
    'busy_seconds', v_busy_secs,
    'away_seconds', v_away_secs,
    'attendance_status', COALESCE(v_attendance.status, 'UNRECORDED'),
    'check_in_at', v_attendance.check_in_at
  );
END;
$fn$;

REVOKE ALL ON FUNCTION public.transition_member_presence(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transition_member_presence(uuid, text, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.transition_member_presence(uuid, text, text) TO authenticated;

-- 6. Enable Realtime updates for live presence & attendance monitoring
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'clinic_member_presence'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.clinic_member_presence;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'clinic_attendance'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.clinic_attendance;
    END IF;
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
