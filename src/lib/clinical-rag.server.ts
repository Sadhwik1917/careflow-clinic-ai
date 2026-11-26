/**
 * Server-only Multi-Source Patient Clinical Context Builder (Phase-2 Sub-Stage 3.1).
 *
 * Organizes longitudinal patient medical records (consultations, vitals, prescriptions)
 * into a structured, token-budgeted clinical context window with verifiable citations.
 *
 * Strict Security Boundaries:
 * - Queries are strictly tenant-isolated by clinic_id = clinicId and patient_id = patientId.
 * - Prioritizes recent health records and truncates older history cleanly at record boundaries.
 */

import type {
  RagPassage,
  ClinicalCitation,
  PatientTimelineMetadata,
} from "@/lib/rag";
import type { Rpc } from "@/lib/rag.server";

export interface BuildPatientClinicalContextOptions {
  clinicId: string;
  patientId: string;
  maxChars?: number | undefined;
  patient?: any | undefined;
  passages?: RagPassage[] | undefined;
}

export interface PatientClinicalContextResult {
  patientContext: string;
  vitalTrendsSummary: string;
  citations: ClinicalCitation[];
  timelineMetadata: PatientTimelineMetadata;
  patient: {
    id: string;
    clinic_id: string;
    first_name: string;
    last_name?: string | null | undefined;
    patient_number: string;
    date_of_birth?: string | null | undefined;
    gender?: string | null | undefined;
    phone?: string | null | undefined;
    notes?: string | null | undefined;
  };
  includedConsultations: any[];
  includedVitals: any[];
  includedPrescriptions: any[];
}

export interface BuildClinicalCitationsParams {
  consultations?: any[] | undefined;
  vitals?: any[] | undefined;
  prescriptions?: any[] | undefined;
  passages?: RagPassage[] | undefined;
}

/**
 * Computes a concise longitudinal vital trends summary comparing latest reading
 * against prior baseline when multiple entries exist.
 */
export function calculateVitalTrends(vitals: any[]): string {
  if (!vitals || vitals.length === 0) {
    return "No vitals recorded.";
  }

  const v0 = vitals[0];
  const date0 = (v0.recorded_at || v0.created_at || "").slice(0, 10);

  if (vitals.length === 1) {
    const parts: string[] = [];
    if (v0.blood_pressure_systolic != null && v0.blood_pressure_diastolic != null) {
      parts.push(`BP ${v0.blood_pressure_systolic}/${v0.blood_pressure_diastolic} mmHg`);
    }
    if (v0.heart_rate != null) {
      parts.push(`HR ${v0.heart_rate} bpm`);
    }
    if (v0.oxygen_saturation != null) {
      parts.push(`SpO2 ${v0.oxygen_saturation}%`);
    }
    if (v0.temperature != null) {
      parts.push(`Temp ${v0.temperature}°F`);
    }
    const wt = v0.weight_kg ?? v0.weight;
    if (wt != null) {
      parts.push(`Weight ${wt} kg`);
    }
    return `Baseline vitals (${date0 || "latest"}): ${parts.length > 0 ? parts.join(", ") : "Recorded"}.`;
  }

  const v1 = vitals[1];
  const date1 = (v1.recorded_at || v1.created_at || "").slice(0, 10);
  const trendParts: string[] = [];

  // 1. Blood Pressure Trend
  if (
    v0.blood_pressure_systolic != null &&
    v0.blood_pressure_diastolic != null &&
    v1.blood_pressure_systolic != null &&
    v1.blood_pressure_diastolic != null
  ) {
    const diffSys = v0.blood_pressure_systolic - v1.blood_pressure_systolic;
    const diffDia = v0.blood_pressure_diastolic - v1.blood_pressure_diastolic;
    const signSys = diffSys > 0 ? "+" : "";
    const signDia = diffDia > 0 ? "+" : "";
    let desc = "stable";
    if (diffSys >= 10 || diffDia >= 5) desc = "elevated";
    else if (diffSys <= -10 || diffDia <= -5) desc = "decreased";
    trendParts.push(
      `BP ${v0.blood_pressure_systolic}/${v0.blood_pressure_diastolic} vs prior ${v1.blood_pressure_systolic}/${v1.blood_pressure_diastolic} mmHg (${signSys}${diffSys}/${signDia}${diffDia} mmHg, ${desc})`,
    );
  } else if (v0.blood_pressure_systolic != null && v0.blood_pressure_diastolic != null) {
    trendParts.push(`BP ${v0.blood_pressure_systolic}/${v0.blood_pressure_diastolic} mmHg`);
  }

  // 2. Heart Rate Trend
  if (v0.heart_rate != null && v1.heart_rate != null) {
    const diffHr = v0.heart_rate - v1.heart_rate;
    const signHr = diffHr > 0 ? "+" : "";
    trendParts.push(`HR ${v0.heart_rate} vs prior ${v1.heart_rate} bpm (${signHr}${diffHr} bpm)`);
  } else if (v0.heart_rate != null) {
    trendParts.push(`HR ${v0.heart_rate} bpm`);
  }

  // 3. SpO2 Trend
  if (v0.oxygen_saturation != null && v1.oxygen_saturation != null) {
    const diffSpo2 = v0.oxygen_saturation - v1.oxygen_saturation;
    const signSpo2 = diffSpo2 > 0 ? "+" : "";
    trendParts.push(`SpO2 ${v0.oxygen_saturation}% vs prior ${v1.oxygen_saturation}% (${signSpo2}${diffSpo2}%)`);
  } else if (v0.oxygen_saturation != null) {
    trendParts.push(`SpO2 ${v0.oxygen_saturation}%`);
  }

  // 4. Temperature Trend
  if (v0.temperature != null && v1.temperature != null) {
    const diffTemp = Math.round((v0.temperature - v1.temperature) * 10) / 10;
    const signTemp = diffTemp > 0 ? "+" : "";
    trendParts.push(`Temp ${v0.temperature}°F vs prior ${v1.temperature}°F (${signTemp}${diffTemp}°F)`);
  } else if (v0.temperature != null) {
    trendParts.push(`Temp ${v0.temperature}°F`);
  }

  // 5. Weight Trend
  const wt0 = v0.weight_kg ?? v0.weight;
  const wt1 = v1.weight_kg ?? v1.weight;
  if (wt0 != null && wt1 != null) {
    const diffWt = Math.round((wt0 - wt1) * 10) / 10;
    const signWt = diffWt > 0 ? "+" : "";
    trendParts.push(`Weight ${wt0} vs prior ${wt1} kg (${signWt}${diffWt} kg)`);
  } else if (wt0 != null) {
    trendParts.push(`Weight ${wt0} kg`);
  }

  const dateSpan = date0 && date1 ? ` (${date0} vs ${date1})` : "";
  return `Latest vs Prior Baseline${dateSpan}: ${trendParts.join("; ")}.`;
}

/**
 * Builds structured citations for included clinical records and retrieved knowledge passages.
 */
export function buildClinicalCitations(
  paramOrConsultations?: BuildClinicalCitationsParams | any[],
  vitals?: any[],
  prescriptions?: any[],
  passages?: RagPassage[],
): ClinicalCitation[] {
  let consultList: any[] = [];
  let vitalsList: any[] = [];
  let prescriptList: any[] = [];
  let passageList: RagPassage[] = [];

  if (
    paramOrConsultations &&
    !Array.isArray(paramOrConsultations) &&
    typeof paramOrConsultations === "object"
  ) {
    consultList = paramOrConsultations.consultations ?? [];
    vitalsList = paramOrConsultations.vitals ?? [];
    prescriptList = paramOrConsultations.prescriptions ?? [];
    passageList = paramOrConsultations.passages ?? [];
  } else {
    consultList = Array.isArray(paramOrConsultations) ? paramOrConsultations : [];
    vitalsList = vitals ?? [];
    prescriptList = prescriptions ?? [];
    passageList = passages ?? [];
  }

  const citations: ClinicalCitation[] = [];

  // 1. Consultations
  for (const c of consultList) {
    if (!c?.id) continue;
    const dateStr = (c.created_at || "").slice(0, 10);
    const diagnosis = c.diagnosis ? `Diagnosis: ${c.diagnosis}` : "";
    const complaint = c.chief_complaint ? `Complaint: ${c.chief_complaint}` : "";
    const summaryParts = [diagnosis, complaint].filter(Boolean);
    const summary =
      summaryParts.length > 0
        ? summaryParts.join(". ")
        : c.clinical_notes || c.assessment || "Consultation record";

    citations.push({
      id: c.id,
      sourceType: "CONSULTATION",
      label: dateStr ? `Consultation (${dateStr})` : "Consultation",
      ...(c.created_at ? { recordedAt: c.created_at } : {}),
      summary,
    });
  }

  // 2. Vitals
  for (const v of vitalsList) {
    if (!v?.id) continue;
    const dateStr = (v.recorded_at || v.created_at || "").slice(0, 10);
    const recordedAt = v.recorded_at || v.created_at || undefined;
    const parts: string[] = [];
    if (v.blood_pressure_systolic != null && v.blood_pressure_diastolic != null) {
      parts.push(`BP: ${v.blood_pressure_systolic}/${v.blood_pressure_diastolic} mmHg`);
    }
    if (v.heart_rate != null) parts.push(`HR: ${v.heart_rate} bpm`);
    if (v.oxygen_saturation != null) parts.push(`SpO2: ${v.oxygen_saturation}%`);
    if (v.temperature != null) parts.push(`Temp: ${v.temperature} F`);
    const wt = v.weight_kg ?? v.weight;
    if (wt != null) parts.push(`Weight: ${wt} kg`);

    citations.push({
      id: v.id,
      sourceType: "VITALS",
      label: dateStr ? `Vitals (${dateStr})` : "Vitals",
      ...(recordedAt ? { recordedAt } : {}),
      summary: parts.join(", ") || "Vitals record",
    });
  }

  // 3. Prescriptions
  for (const p of prescriptList) {
    if (!p?.id) continue;
    const dateStr = (p.prescription_date || p.created_at || "").slice(0, 10);
    const recordedAt = p.prescription_date || p.created_at || undefined;
    const rawItems = Array.isArray(p.items)
      ? p.items
      : Array.isArray(p.prescription_items)
        ? p.prescription_items
        : [];
    const itemsStr = rawItems
      .map((it: any) => {
        const name = it.medication_name || it.medicine_name || "Medication";
        const dosage = it.dosage ? ` ${it.dosage}` : "";
        const freq = it.frequency ? ` (${it.frequency})` : "";
        return `${name}${dosage}${freq}`;
      })
      .join("; ");

    citations.push({
      id: p.id,
      sourceType: "PRESCRIPTION",
      label: dateStr ? `Prescription (${dateStr})` : "Prescription",
      ...(recordedAt ? { recordedAt } : {}),
      summary: `Status: ${p.status || "ACTIVE"}. Medications: ${itemsStr || "None"}`,
    });
  }

  // 4. Knowledge Passages
  for (const passage of passageList) {
    if (!passage?.chunkId && !passage?.title) continue;
    citations.push({
      id: passage.chunkId || passage.documentId || passage.sourceKey,
      sourceType: "KNOWLEDGE",
      label: passage.title,
      summary: passage.content ? passage.content.slice(0, 200).trim() : "",
      similarity: passage.similarity,
      sourceKey: passage.sourceKey,
    });
  }

  return citations;
}

function calculateAge(dob: string | null | undefined): number | null {
  if (!dob) return null;
  const birth = new Date(dob);
  if (Number.isNaN(birth.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - birth.getFullYear();
  const m = now.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < birth.getDate())) {
    age--;
  }
  return age >= 0 ? age : null;
}

function formatPrescriptionEntry(p: any, idx: number): string {
  const rawItems = Array.isArray(p.items)
    ? p.items
    : Array.isArray(p.prescription_items)
      ? p.prescription_items
      : [];
  const itemsStr = rawItems
    .map((it: any) => {
      const name = it.medication_name || it.medicine_name || "Medication";
      const dosage = it.dosage ? ` ${it.dosage}` : "";
      const freq = it.frequency ? `, ${it.frequency}` : "";
      const dur = it.duration
        ? `, ${it.duration}`
        : it.duration_days
          ? `, ${it.duration_days} days`
          : "";
      const inst = it.instructions ? `; Instructions: ${it.instructions}` : "";
      return `${name}${dosage} (${(freq + dur).replace(/^,\s*/, "")}${inst})`;
    })
    .join("; ");

  return `[Prescription ${idx}] Date: ${p.created_at || p.prescription_date || "N/A"}, Status: ${p.status || "ACTIVE"}, Items: ${itemsStr || "None"}`;
}

function formatVitalEntry(v: any, idx: number): string {
  const parts: string[] = [];
  if (v.blood_pressure_systolic != null && v.blood_pressure_diastolic != null) {
    parts.push(`BP: ${v.blood_pressure_systolic}/${v.blood_pressure_diastolic} mmHg`);
  }
  if (v.heart_rate != null) parts.push(`HR: ${v.heart_rate} bpm`);
  if (v.temperature != null) parts.push(`Temp: ${v.temperature} F`);
  if (v.oxygen_saturation != null) parts.push(`SpO2: ${v.oxygen_saturation}%`);
  const wt = v.weight_kg ?? v.weight;
  if (wt != null) parts.push(`Weight: ${wt} kg`);

  const vitalsText = parts.length > 0 ? parts.join(", ") : "Recorded";
  return `[Vitals ${idx}] Date: ${v.recorded_at || v.created_at || "N/A"}, ${vitalsText}`;
}

function formatConsultationEntry(c: any, idx: number): string {
  return `[Consultation ${idx}] Date: ${c.created_at || "N/A"}, Complaint: ${c.chief_complaint || "N/A"}, Diagnosis: ${c.diagnosis || "N/A"}, Notes: ${c.clinical_notes || c.assessment || "N/A"}`;
}

/**
 * Multi-Source Patient Clinical Context Assembler.
 * Scopes all records strictly by clinic_id = clinicId and patient_id = patientId.
 * Prioritizes records by clinical hierarchy within token/character budget.
 */
export async function buildPatientClinicalContext(
  db: Rpc & { from: (table: string) => any },
  options: BuildPatientClinicalContextOptions,
): Promise<PatientClinicalContextResult> {
  const { clinicId, patientId, maxChars = 12000 } = options;

  // 1. Fetch patient demographic header if not provided
  let patient = options.patient;
  if (!patient) {
    const { data: pData, error: pError } = await db
      .from("patients")
      .select("id, clinic_id, first_name, last_name, patient_number, date_of_birth, gender, phone, notes")
      .eq("id", patientId)
      .eq("clinic_id", clinicId)
      .maybeSingle();

    if (pError || !pData) {
      throw new Error("NOT_AUTHORISED");
    }
    patient = pData;
  }

  // Explicit defense-in-depth assertion: reject missing or cross-tenant patient records before downstream queries
  if (!patient || patient.clinic_id !== clinicId || patient.id !== patientId) {
    throw new Error("NOT_AUTHORISED");
  }

  // 2. Fetch longitudinal clinical records strictly scoped to this clinic and patient
  const [consultsRes, vitalsRes, prescriptsRes] = await Promise.all([
    db
      .from("consultations")
      .select("id, clinic_id, patient_id, chief_complaint, diagnosis, assessment, clinical_notes, follow_up_date, created_at, status")
      .eq("patient_id", patientId)
      .eq("clinic_id", clinicId)
      .order("created_at", { ascending: false })
      .limit(20),
    db
      .from("vitals")
      .select(
        "id, clinic_id, patient_id, blood_pressure_systolic, blood_pressure_diastolic, heart_rate, temperature, respiratory_rate, oxygen_saturation, weight_kg, height_cm, weight, height, recorded_at, created_at",
      )
      .eq("patient_id", patientId)
      .eq("clinic_id", clinicId)
      .order("recorded_at", { ascending: false })
      .limit(20),
    db
      .from("prescriptions")
      .select(
        "id, clinic_id, patient_id, status, created_at, prescription_date, instructions, items:prescription_items(id, medication_name, medicine_name, dosage, frequency, duration_days, duration, instructions)",
      )
      .eq("patient_id", patientId)
      .eq("clinic_id", clinicId)
      .order("created_at", { ascending: false })
      .limit(20),
  ]);

  const consultations = consultsRes.data ?? [];
  const vitals = vitalsRes.data ?? [];
  const prescriptions = prescriptsRes.data ?? [];

  // 3. Build Demographics Header
  const age = calculateAge(patient.date_of_birth);
  const headerLines: string[] = [
    `Patient: ${patient.first_name} ${patient.last_name || ""}`.trim() + ` (${patient.patient_number})`,
    `Gender: ${patient.gender || "Unknown"}, DOB: ${patient.date_of_birth || "Unknown"}` +
      (age !== null ? ` (Age: ${age})` : ""),
    patient.phone ? `Phone: ${patient.phone}` : "",
    patient.notes ? `General Notes: ${patient.notes}` : "",
  ].filter(Boolean);
  const headerText = headerLines.join("\n");

  // 4. Handle Empty-History Edge Case
  const hasHistory =
    consultations.length > 0 || vitals.length > 0 || prescriptions.length > 0;

  if (!hasHistory) {
    const emptyContext = `${headerText}\n\nNo prior consultations, vitals, or prescriptions recorded for this patient.`;
    const citations = options.passages
      ? buildClinicalCitations({ passages: options.passages })
      : [];

    return {
      patientContext: emptyContext,
      vitalTrendsSummary: "No vitals recorded.",
      citations,
      timelineMetadata: {
        consultationsCount: 0,
        vitalsCount: 0,
        prescriptionsCount: 0,
        truncated: false,
        contextChars: emptyContext.length,
      },
      patient,
      includedConsultations: [],
      includedVitals: [],
      includedPrescriptions: [],
    };
  }

  // 5. Priority-Based Token/Character Budget Allocation
  // Priority order:
  // 1. Patient demographics & baseline header
  // 2. Active / most recent prescriptions
  // 3. Latest vitals & longitudinal vital trends
  // 4. Most recent consultations (walking backward chronologically)
  let allocatedChars = headerText.length;
  let truncated = false;

  // Format candidate blocks
  const vitalTrendsSummary = calculateVitalTrends(vitals);

  // Priority 2: Prescriptions
  const includedPrescriptions: any[] = [];
  const prescriptionTexts: string[] = [];
  const rxHeader = "\n\nRecent Prescriptions:";
  if (allocatedChars + rxHeader.length > maxChars) {
    truncated = true;
  } else {
    allocatedChars += rxHeader.length;
    if (prescriptions.length === 0) {
      const emptyRx = "\nNo prescriptions recorded.";
      if (allocatedChars + emptyRx.length <= maxChars) {
        prescriptionTexts.push("No prescriptions recorded.");
        allocatedChars += emptyRx.length;
      } else {
        truncated = true;
      }
    } else {
      for (let i = 0; i < prescriptions.length; i++) {
        const text = formatPrescriptionEntry(prescriptions[i], i + 1);
        const line = "\n" + text;
        if (allocatedChars + line.length <= maxChars) {
          includedPrescriptions.push(prescriptions[i]);
          prescriptionTexts.push(text);
          allocatedChars += line.length;
        } else {
          truncated = true;
          break;
        }
      }
    }
  }

  // Priority 3: Vitals & Longitudinal Trends
  const includedVitals: any[] = [];
  const vitalsTexts: string[] = [];
  const vitalsHeader = "\n\nRecent Vitals:";
  if (allocatedChars + vitalsHeader.length > maxChars) {
    truncated = true;
  } else {
    allocatedChars += vitalsHeader.length;
    if (vitals.length === 0) {
      const emptyV = "\nNo vitals recorded.";
      if (allocatedChars + emptyV.length <= maxChars) {
        vitalsTexts.push("No vitals recorded.");
        allocatedChars += emptyV.length;
      } else {
        truncated = true;
      }
    } else {
      for (let i = 0; i < vitals.length; i++) {
        const text = formatVitalEntry(vitals[i], i + 1);
        const line = "\n" + text;
        if (allocatedChars + line.length <= maxChars) {
          includedVitals.push(vitals[i]);
          vitalsTexts.push(text);
          allocatedChars += line.length;
        } else {
          truncated = true;
          break;
        }
      }
      // Add vital trend summary if space permits
      if (includedVitals.length > 0 && vitalTrendsSummary) {
        const trendLine = `\nVital Sign Trends: ${vitalTrendsSummary}`;
        if (allocatedChars + trendLine.length <= maxChars) {
          vitalsTexts.push(`Vital Sign Trends: ${vitalTrendsSummary}`);
          allocatedChars += trendLine.length;
        } else {
          truncated = true;
        }
      }
    }
  }

  // Priority 4: Consultations (walking backward chronologically)
  const includedConsultations: any[] = [];
  const consultationTexts: string[] = [];
  const consultHeader = "\n\nRecent Consultations:";
  if (allocatedChars + consultHeader.length > maxChars) {
    truncated = true;
  } else {
    allocatedChars += consultHeader.length;
    if (consultations.length === 0) {
      const emptyC = "\nNo prior consultations recorded.";
      if (allocatedChars + emptyC.length <= maxChars) {
        consultationTexts.push("No prior consultations recorded.");
        allocatedChars += emptyC.length;
      } else {
        truncated = true;
      }
    } else {
      for (let i = 0; i < consultations.length; i++) {
        const text = formatConsultationEntry(consultations[i], i + 1);
        const line = "\n" + text;
        if (allocatedChars + line.length <= maxChars) {
          includedConsultations.push(consultations[i]);
          consultationTexts.push(text);
          allocatedChars += line.length;
        } else {
          truncated = true;
          break;
        }
      }
    }
  }

  if (
    consultations.length > includedConsultations.length ||
    vitals.length > includedVitals.length ||
    prescriptions.length > includedPrescriptions.length
  ) {
    truncated = true;
  }

  // 6. Assemble Patient Context
  const sections: string[] = [headerText];
  if (consultationTexts.length > 0) {
    sections.push("Recent Consultations:\n" + consultationTexts.join("\n"));
  }
  if (vitalsTexts.length > 0) {
    sections.push("Recent Vitals:\n" + vitalsTexts.join("\n"));
  }
  if (prescriptionTexts.length > 0) {
    sections.push("Recent Prescriptions:\n" + prescriptionTexts.join("\n"));
  }

  const patientContext = sections.join("\n\n");

  // 7. Generate Citations for Included Records
  const citations = buildClinicalCitations({
    consultations: includedConsultations,
    vitals: includedVitals,
    prescriptions: includedPrescriptions,
    passages: options.passages,
  });

  const timelineMetadata: PatientTimelineMetadata = {
    consultationsCount: includedConsultations.length,
    vitalsCount: includedVitals.length,
    prescriptionsCount: includedPrescriptions.length,
    truncated,
    contextChars: patientContext.length,
  };

  return {
    patientContext,
    vitalTrendsSummary,
    citations,
    timelineMetadata,
    patient,
    includedConsultations,
    includedVitals,
    includedPrescriptions,
  };
}
