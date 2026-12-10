-- Phase 1 Finalization (Batch 2.2): Atomic Doctor & Staff Invitation Preview + Acceptance
-- NOTE: Local unapplied migration for review before owner release push.

-- 1. Preview clinic invitation (Safe for unauthenticated callers and non-member invitees)
CREATE OR REPLACE FUNCTION public.preview_clinic_invitation(p_invitation uuid)
RETURNS TABLE (
  invitation_id uuid,
  clinic_name text,
  role public.member_role,
  email text,
  masked_email text,
  status text,
  expires_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_inv public.clinic_invitations%ROWTYPE;
  v_clinic_name text;
  v_is_operational boolean;
  v_masked text;
  v_local text;
  v_domain text;
  v_uid uuid := auth.uid();
  v_caller_email text;
  v_returned_email text := NULL;
BEGIN
  IF p_invitation IS NULL THEN
    RETURN QUERY SELECT NULL::uuid, NULL::text, NULL::public.member_role, NULL::text, NULL::text, 'NOT_FOUND'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_inv
  FROM public.clinic_invitations
  WHERE id = p_invitation;

  IF NOT FOUND OR v_inv.role NOT IN ('DOCTOR'::public.member_role, 'STAFF'::public.member_role) THEN
    RETURN QUERY SELECT p_invitation, NULL::text, NULL::public.member_role, NULL::text, NULL::text, 'NOT_FOUND'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT COALESCE(NULLIF(c.display_name, ''), c.name)
  INTO v_clinic_name
  FROM public.clinics c
  WHERE c.id = v_inv.clinic_id;

  -- Use private.clinic_is_operational so legitimate non-member invitees can evaluate
  -- clinic active/verification/subscription status without already holding clinic_members.
  v_is_operational := COALESCE(private.clinic_is_operational(v_inv.clinic_id), false);

  IF v_inv.email IS NOT NULL AND position('@' IN v_inv.email) > 1 THEN
    v_local := split_part(v_inv.email, '@', 1);
    v_domain := split_part(v_inv.email, '@', 2);
    IF length(v_local) <= 2 THEN
      v_masked := substr(v_local, 1, 1) || '***@' || v_domain;
    ELSE
      v_masked := substr(v_local, 1, 1) || '***' || substr(v_local, length(v_local), 1) || '@' || v_domain;
    END IF;
  ELSE
    v_masked := '***';
  END IF;

  -- Only disclose unmasked email when caller is authenticated with the matching email.
  IF v_uid IS NOT NULL THEN
    SELECT u.email INTO v_caller_email
    FROM auth.users u
    WHERE u.id = v_uid;

    IF v_caller_email IS NOT NULL AND lower(btrim(v_inv.email)) = lower(btrim(v_caller_email)) THEN
      v_returned_email := v_inv.email;
    END IF;
  END IF;

  IF v_inv.status = 'CANCELLED'::public.invitation_status THEN
    RETURN QUERY SELECT v_inv.id, v_clinic_name, v_inv.role, v_returned_email, v_masked, 'CANCELLED'::text, v_inv.expires_at;
  ELSIF v_inv.status = 'ACCEPTED'::public.invitation_status THEN
    RETURN QUERY SELECT v_inv.id, v_clinic_name, v_inv.role, v_returned_email, v_masked, 'ACCEPTED'::text, v_inv.expires_at;
  ELSIF NOT v_is_operational THEN
    RETURN QUERY SELECT v_inv.id, v_clinic_name, v_inv.role, v_returned_email, v_masked, 'NON_OPERATIONAL'::text, v_inv.expires_at;
  ELSIF v_inv.status = 'EXPIRED'::public.invitation_status OR v_inv.expires_at <= now() THEN
    RETURN QUERY SELECT v_inv.id, v_clinic_name, v_inv.role, v_returned_email, v_masked, 'EXPIRED'::text, v_inv.expires_at;
  ELSIF v_inv.status <> 'PENDING'::public.invitation_status THEN
    RETURN QUERY SELECT v_inv.id, v_clinic_name, v_inv.role, v_returned_email, v_masked, 'NOT_FOUND'::text, v_inv.expires_at;
  ELSE
    RETURN QUERY SELECT v_inv.id, v_clinic_name, v_inv.role, v_returned_email, v_masked, 'VALID'::text, v_inv.expires_at;
  END IF;
END;
$fn$;

REVOKE ALL ON FUNCTION public.preview_clinic_invitation(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.preview_clinic_invitation(uuid) TO anon, authenticated, service_role;


-- 2. Atomic clinic invitation acceptance (replaces single-arg overload cleanly)
DROP FUNCTION IF EXISTS public.accept_clinic_invitation(uuid);

CREATE OR REPLACE FUNCTION public.accept_clinic_invitation(
  p_invitation uuid,
  p_display_name text DEFAULT NULL,
  p_doctor_profile jsonb DEFAULT NULL,
  p_staff_profile jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_user uuid := auth.uid();
  v_user_email text;
  v_profile_status text;
  v_platform_role public.platform_role;
  v_inv public.clinic_invitations%ROWTYPE;
  v_existing_member public.clinic_members%ROWTYPE;
  v_existing_doctor public.doctor_profiles%ROWTYPE;
  v_clinic record;
  v_key text;
  v_display_name text;
  v_specialization text;
  v_department text;
  v_qualification text;
  v_experience_raw text;
  v_experience_years integer;
  v_license_number text;
  v_fee_raw text;
  v_consultation_fee numeric(12,2);
  v_bio text;
  v_staff_phone text;
  v_member_display_name text;
  v_role_label text;
  v_updated_rows integer;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not signed in.';
  END IF;

  IF p_invitation IS NULL THEN
    RAISE EXCEPTION 'Invalid invitation token.';
  END IF;

  -- Verify active USER profile (platform admins cannot accept clinic memberships)
  SELECT p.status, p.platform_role
  INTO v_profile_status, v_platform_role
  FROM public.profiles p
  WHERE p.id = v_user;

  IF NOT FOUND OR v_profile_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Active user profile required.';
  END IF;

  IF v_platform_role <> 'USER'::public.platform_role THEN
    RAISE EXCEPTION 'Platform administrators cannot accept clinic invitations.';
  END IF;

  SELECT u.email INTO v_user_email
  FROM auth.users u
  WHERE u.id = v_user;

  IF v_user_email IS NULL OR btrim(v_user_email) = '' THEN
    RAISE EXCEPTION 'User email not found.';
  END IF;

  -- Validate payload types & whitelists before acquiring row locks or making any writes
  IF p_doctor_profile IS NOT NULL AND p_doctor_profile <> 'null'::jsonb THEN
    IF jsonb_typeof(p_doctor_profile) <> 'object' THEN
      RAISE EXCEPTION 'Invalid doctor profile payload.';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_doctor_profile) LOOP
      IF v_key <> ALL (ARRAY[
        'displayName',
        'display_name',
        'specialization',
        'department',
        'qualification',
        'experience_years',
        'license_number',
        'consultation_fee',
        'bio'
      ]) THEN
        RAISE EXCEPTION 'Unsupported doctor profile field: %', v_key;
      END IF;
    END LOOP;
  END IF;

  IF p_staff_profile IS NOT NULL AND p_staff_profile <> 'null'::jsonb THEN
    IF jsonb_typeof(p_staff_profile) <> 'object' THEN
      RAISE EXCEPTION 'Invalid staff profile payload.';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_staff_profile) LOOP
      IF v_key <> ALL (ARRAY['displayName', 'display_name', 'phone']) THEN
        RAISE EXCEPTION 'Unsupported staff profile field: %', v_key;
      END IF;
    END LOOP;
  END IF;

  -- Lock invitation row to prevent duplicate or concurrent redemption
  SELECT * INTO v_inv
  FROM public.clinic_invitations
  WHERE id = p_invitation
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found.';
  END IF;

  -- Disallow OWNER or PLATFORM_ADMIN invitation redemption
  IF v_inv.role NOT IN ('DOCTOR'::public.member_role, 'STAFF'::public.member_role) THEN
    RAISE EXCEPTION 'Only doctor or staff invitations may be accepted.';
  END IF;

  -- Reject STAFF requests containing doctor-only onboarding data before any writes
  IF v_inv.role <> 'DOCTOR'::public.member_role
     AND p_doctor_profile IS NOT NULL
     AND p_doctor_profile <> 'null'::jsonb THEN
    RAISE EXCEPTION 'Doctor profile details are not allowed for non-doctor invitations.';
  END IF;

  IF v_inv.role <> 'STAFF'::public.member_role
     AND p_staff_profile IS NOT NULL
     AND p_staff_profile <> 'null'::jsonb THEN
    RAISE EXCEPTION 'Staff profile details are not allowed for non-staff invitations.';
  END IF;

  -- Verify pending status before any mutation
  IF v_inv.status = 'ACCEPTED'::public.invitation_status THEN
    RAISE EXCEPTION 'Invitation has already been accepted.';
  ELSIF v_inv.status = 'CANCELLED'::public.invitation_status THEN
    RAISE EXCEPTION 'Invitation has been cancelled.';
  ELSIF v_inv.status = 'EXPIRED'::public.invitation_status THEN
    RAISE EXCEPTION 'Invitation has expired.';
  ELSIF v_inv.status <> 'PENDING'::public.invitation_status THEN
    RAISE EXCEPTION 'Invitation is no longer valid.';
  END IF;

  -- Verify email matches authenticated caller before persisting any change
  IF lower(btrim(v_inv.email)) <> lower(btrim(v_user_email)) THEN
    RAISE EXCEPTION 'This invitation was sent to a different email address.';
  END IF;

  -- Verify clinic operational status for legitimate non-member invitees
  IF NOT COALESCE(private.clinic_is_operational(v_inv.clinic_id), false) THEN
    RAISE EXCEPTION 'Clinic is not operational.';
  END IF;

  -- Check expiry (persists EXPIRED status cleanly without writing onboarding state)
  IF v_inv.expires_at <= now() THEN
    UPDATE public.clinic_invitations
    SET status = 'EXPIRED'::public.invitation_status
    WHERE id = p_invitation;

    RETURN jsonb_build_object(
      'success', false,
      'error', 'Invitation has expired.',
      'status', 'EXPIRED'
    );
  END IF;

  -- Extract & validate whitelisted display name
  v_display_name := NULLIF(
    btrim(
      COALESCE(
        p_display_name,
        p_doctor_profile ->> 'displayName',
        p_doctor_profile ->> 'display_name',
        p_staff_profile ->> 'displayName',
        p_staff_profile ->> 'display_name',
        ''
      )
    ),
    ''
  );
  IF v_display_name IS NOT NULL AND char_length(v_display_name) > 120 THEN
    RAISE EXCEPTION 'Display name must be 120 characters or fewer.';
  END IF;

  -- Validate whitelisted doctor onboarding fields when role is DOCTOR and payload is supplied
  IF v_inv.role = 'DOCTOR'::public.member_role
     AND p_doctor_profile IS NOT NULL
     AND p_doctor_profile <> 'null'::jsonb THEN
    IF p_doctor_profile ? 'specialization' THEN
      v_specialization := NULLIF(btrim(COALESCE(p_doctor_profile ->> 'specialization', '')), '');
      IF v_specialization IS NULL OR char_length(v_specialization) > 120 THEN
        RAISE EXCEPTION 'Doctor specialization is required and must be 120 characters or fewer.';
      END IF;
    ELSE
      v_specialization := NULL;
    END IF;

    v_department := NULLIF(btrim(COALESCE(p_doctor_profile ->> 'department', '')), '');
    IF v_department IS NOT NULL AND char_length(v_department) > 120 THEN
      RAISE EXCEPTION 'Department must be 120 characters or fewer.';
    END IF;

    v_qualification := NULLIF(btrim(COALESCE(p_doctor_profile ->> 'qualification', '')), '');
    IF v_qualification IS NOT NULL AND char_length(v_qualification) > 200 THEN
      RAISE EXCEPTION 'Qualification must be 200 characters or fewer.';
    END IF;

    v_license_number := NULLIF(btrim(COALESCE(p_doctor_profile ->> 'license_number', '')), '');
    IF v_license_number IS NOT NULL AND char_length(v_license_number) > 80 THEN
      RAISE EXCEPTION 'License number must be 80 characters or fewer.';
    END IF;

    v_bio := NULLIF(btrim(COALESCE(p_doctor_profile ->> 'bio', '')), '');
    IF v_bio IS NOT NULL AND char_length(v_bio) > 2000 THEN
      RAISE EXCEPTION 'Bio must be 2000 characters or fewer.';
    END IF;

    IF (p_doctor_profile ? 'experience_years')
       AND jsonb_typeof(p_doctor_profile -> 'experience_years') <> 'null' THEN
      IF jsonb_typeof(p_doctor_profile -> 'experience_years') NOT IN ('number', 'string') THEN
        RAISE EXCEPTION 'Experience years must be a whole number between 0 and 70.';
      END IF;
      v_experience_raw := btrim(p_doctor_profile ->> 'experience_years');
      IF v_experience_raw = '' THEN
        v_experience_years := 0;
      ELSIF v_experience_raw ~ '^-?\d+$' THEN
        v_experience_years := v_experience_raw::integer;
      ELSE
        RAISE EXCEPTION 'Experience years must be a whole number between 0 and 70.';
      END IF;
      IF v_experience_years < 0 OR v_experience_years > 70 THEN
        RAISE EXCEPTION 'Experience years must be a whole number between 0 and 70.';
      END IF;
    ELSE
      v_experience_years := 0;
    END IF;

    IF (p_doctor_profile ? 'consultation_fee')
       AND jsonb_typeof(p_doctor_profile -> 'consultation_fee') <> 'null' THEN
      IF jsonb_typeof(p_doctor_profile -> 'consultation_fee') NOT IN ('number', 'string') THEN
        RAISE EXCEPTION 'Consultation fee must be a valid amount between 0 and 1000000.';
      END IF;
      v_fee_raw := btrim(p_doctor_profile ->> 'consultation_fee');
      IF v_fee_raw = '' THEN
        v_consultation_fee := NULL;
      ELSIF v_fee_raw ~ '^-?\d+(\.\d+)?$' THEN
        v_consultation_fee := v_fee_raw::numeric(12,2);
      ELSE
        RAISE EXCEPTION 'Consultation fee must be a valid amount between 0 and 1000000.';
      END IF;
      IF v_consultation_fee IS NOT NULL AND (v_consultation_fee < 0 OR v_consultation_fee > 1000000) THEN
        RAISE EXCEPTION 'Consultation fee must be a valid amount between 0 and 1000000.';
      END IF;
    ELSE
      v_consultation_fee := NULL;
    END IF;
  END IF;

  -- Validate whitelisted staff phone when role is STAFF
  IF v_inv.role = 'STAFF'::public.member_role
     AND p_staff_profile IS NOT NULL
     AND p_staff_profile <> 'null'::jsonb THEN
    v_staff_phone := NULLIF(btrim(COALESCE(p_staff_profile ->> 'phone', '')), '');
    IF v_staff_phone IS NOT NULL AND char_length(v_staff_phone) > 30 THEN
      RAISE EXCEPTION 'Phone number must be 30 characters or fewer.';
    END IF;
  END IF;

  -- 1. Activate or create clinic membership
  SELECT * INTO v_existing_member
  FROM public.clinic_members
  WHERE clinic_id = v_inv.clinic_id AND user_id = v_user
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing_member.role = 'OWNER'::public.member_role THEN
      RAISE EXCEPTION 'Clinic owner membership cannot be modified through an invitation.';
    END IF;
    IF v_existing_member.status = 'ACTIVE'::public.member_status THEN
      RAISE EXCEPTION 'You are already an active member of this clinic.';
    END IF;

    UPDATE public.clinic_members
    SET
      role = v_inv.role,
      status = 'ACTIVE'::public.member_status,
      joined_at = COALESCE(joined_at, now()),
      updated_at = now()
    WHERE id = v_existing_member.id;
  ELSE
    INSERT INTO public.clinic_members (clinic_id, user_id, role, status, joined_at)
    VALUES (v_inv.clinic_id, v_user, v_inv.role, 'ACTIVE'::public.member_status, now());
  END IF;

  -- 2. Create or update doctor profile using explicitly whitelisted fields
  IF v_inv.role = 'DOCTOR'::public.member_role THEN
    SELECT * INTO v_existing_doctor
    FROM public.doctor_profiles
    WHERE clinic_id = v_inv.clinic_id AND user_id = v_user
    FOR UPDATE;

    IF NOT FOUND THEN
      INSERT INTO public.doctor_profiles (
        clinic_id,
        user_id,
        specialization,
        department,
        qualification,
        experience_years,
        license_number,
        consultation_fee,
        bio,
        status
      )
      VALUES (
        v_inv.clinic_id,
        v_user,
        COALESCE(v_specialization, 'General Practice'),
        v_department,
        v_qualification,
        COALESCE(v_experience_years, 0),
        v_license_number,
        v_consultation_fee,
        v_bio,
        'ACTIVE'::public.doctor_status
      );
    ELSIF p_doctor_profile IS NOT NULL AND p_doctor_profile <> 'null'::jsonb THEN
      UPDATE public.doctor_profiles
      SET
        specialization = COALESCE(v_specialization, specialization),
        department = v_department,
        qualification = v_qualification,
        experience_years = COALESCE(v_experience_years, 0),
        license_number = v_license_number,
        consultation_fee = v_consultation_fee,
        bio = v_bio,
        status = 'ACTIVE'::public.doctor_status,
        updated_at = now()
      WHERE id = v_existing_doctor.id;
    ELSE
      UPDATE public.doctor_profiles
      SET
        status = 'ACTIVE'::public.doctor_status,
        updated_at = now()
      WHERE id = v_existing_doctor.id;
    END IF;
  END IF;

  -- 3. Persist display name (and optional staff phone) on profile inside the same transaction
  IF v_display_name IS NOT NULL OR v_staff_phone IS NOT NULL THEN
    UPDATE public.profiles
    SET
      display_name = COALESCE(v_display_name, display_name),
      phone = COALESCE(v_staff_phone, phone),
      updated_at = now()
    WHERE id = v_user;
  END IF;

  -- 4. Mark invitation accepted
  UPDATE public.clinic_invitations
  SET status = 'ACCEPTED'::public.invitation_status
  WHERE id = p_invitation AND status = 'PENDING'::public.invitation_status;

  GET DIAGNOSTICS v_updated_rows = ROW_COUNT;
  IF v_updated_rows <> 1 THEN
    RAISE EXCEPTION 'Invitation redemption conflict. Please refresh and try again.';
  END IF;

  -- 5. Write corresponding audit event
  INSERT INTO public.audit_logs (clinic_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_inv.clinic_id,
    v_user,
    'MEMBER_INVITATION_ACCEPTED',
    'CLINIC_INVITATION',
    p_invitation,
    jsonb_build_object(
      'role', v_inv.role,
      'email', v_inv.email,
      'has_display_name', v_display_name IS NOT NULL,
      'has_doctor_profile', v_inv.role = 'DOCTOR'::public.member_role AND p_doctor_profile IS NOT NULL AND p_doctor_profile <> 'null'::jsonb,
      'has_staff_profile', v_inv.role = 'STAFF'::public.member_role AND p_staff_profile IS NOT NULL AND p_staff_profile <> 'null'::jsonb
    )
  );

  -- 6. Preserve clinic owner notification behavior atomically
  SELECT c.owner_user_id, COALESCE(NULLIF(btrim(c.display_name), ''), NULLIF(btrim(c.name), ''), 'Clinic') AS clinic_name
  INTO v_clinic
  FROM public.clinics c
  WHERE c.id = v_inv.clinic_id;

  IF FOUND AND v_clinic.owner_user_id IS NOT NULL THEN
    SELECT COALESCE(NULLIF(btrim(p.display_name), ''), v_user_email)
    INTO v_member_display_name
    FROM public.profiles p
    WHERE p.id = v_user;

    v_role_label := CASE WHEN v_inv.role = 'DOCTOR'::public.member_role THEN 'Doctor' ELSE 'Staff' END;

    INSERT INTO public.notifications (
      clinic_id,
      recipient_user_id,
      title,
      message,
      type,
      is_read,
      related_entity_id,
      related_entity_type
    )
    SELECT
      v_inv.clinic_id,
      v_clinic.owner_user_id,
      format('New %s Joined', v_role_label),
      format('%s has joined %s as a %s.', v_member_display_name, v_clinic.clinic_name, v_role_label),
      'MEMBER_JOINED',
      false,
      p_invitation,
      'CLINIC_INVITATION'
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.notifications n
      WHERE n.recipient_user_id = v_clinic.owner_user_id
        AND n.type = 'MEMBER_JOINED'
        AND n.related_entity_id = p_invitation
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'clinic_id', v_inv.clinic_id,
    'role', v_inv.role
  );
END;
$fn$;

REVOKE ALL ON FUNCTION public.accept_clinic_invitation(uuid, text, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_clinic_invitation(uuid, text, jsonb, jsonb) TO authenticated;
