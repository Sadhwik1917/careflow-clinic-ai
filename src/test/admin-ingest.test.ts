import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  chunkMarkdown,
  ingestGovernanceDocument,
  ingestAllGovernanceDocs,
  loadGovernanceSeedDocuments,
  GOVERNANCE_SEED_DOCUMENTS,
  type GovernanceDocumentInput,
} from "@/lib/rag-ingest.server";
import {
  embedPassages,
  searchKnowledgeBase,
  retrieveContext,
  toVec,
} from "@/lib/rag.server";
import { EMBEDDING_DIMS, type RagPassage } from "@/lib/rag";
import { executeAdminRagSearch } from "@/lib/assistant.server";

const SUPER_ADMIN_ID = "00000000-0000-0000-0000-000000000001";
const DOCTOR_ID = "00000000-0000-0000-0000-000000000002";
const OWNER_ID = "00000000-0000-0000-0000-000000000003";
const STAFF_ID = "00000000-0000-0000-0000-000000000004";
const PATIENT_ID = "00000000-0000-0000-0000-000000000005";
const SUSPENDED_ADMIN_ID = "00000000-0000-0000-0000-000000000006";

const makeFakeVector = (dim = 3072, fill = 0.02) => Array(dim).fill(fill);
const fakeEmbed3072 = async (inputs: string[]) => inputs.map(() => makeFakeVector(3072));

const createMockDb = (options?: {
  upsertId?: string;
  upsertError?: unknown;
  reviewError?: unknown;
  searchRows?: any[];
  searchError?: unknown;
}) => {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];

  const rpc = vi.fn((fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args });

    if (fn === "rag_upsert_document") {
      if (options?.upsertError) {
        return Promise.resolve({ data: null, error: options.upsertError });
      }
      return Promise.resolve({ data: options?.upsertId ?? "doc-gov-uuid-1", error: null });
    }

    if (fn === "rag_review_document") {
      if (options?.reviewError) {
        return Promise.resolve({ data: null, error: options.reviewError });
      }
      return Promise.resolve({ data: null, error: null });
    }

    if (fn === "rag_search_confidential" || fn === "rag_search_shared" || fn === "rag_search_clinic") {
      if (options?.searchError) {
        return Promise.resolve({ data: null, error: options.searchError });
      }
      return Promise.resolve({ data: options?.searchRows ?? [], error: null });
    }

    return Promise.resolve({ data: null, error: null });
  });

  return { rpc, calls };
};

const createMockSupabaseClient = (
  profileData: { platform_role: string; status: string } | null,
  searchRows: any[] = []
) => {
  return {
    from: vi.fn((table: string) => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(() => Promise.resolve({ data: profileData, error: null })),
        })),
      })),
    })),
    rpc: vi.fn((fn: string, args: Record<string, unknown>) => {
      if (fn === "rag_search_confidential") {
        return Promise.resolve({ data: searchRows, error: null });
      }
      return Promise.resolve({ data: [], error: null });
    }),
  };
};

describe("Sub-Stage 2.1: Governance Document Ingestion Utility & Seed Data Indexing", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. Platform Governance Seed Documents & Semantic Chunking Engine
  // =========================================================================
  describe("1. Platform Governance Seed Documents & Semantic Chunking Engine", () => {
    it("loads all platform governance seed documents", () => {
      const seedDocs = loadGovernanceSeedDocuments();
      expect(seedDocs.length).toBeGreaterThanOrEqual(3);

      const sourceKeys = seedDocs.map((d) => d.sourceKey);
      expect(sourceKeys).toContain("governance/clinic-verification-policy");
      expect(sourceKeys).toContain("governance/platform-compliance-rules");
      expect(sourceKeys).toContain("governance/subscription-tier-limits");

      for (const doc of seedDocs) {
        expect(doc.title).toBeTruthy();
        expect(doc.sourceKey).toMatch(/^governance\//);
        expect(doc.domain).toBe("CONFIDENTIAL");
        expect(doc.content.length).toBeGreaterThan(500);
      }
    });

    it("splits clinic-verification-policy into structured passages (500–1000 chars)", () => {
      const doc = GOVERNANCE_SEED_DOCUMENTS.find(
        (d) => d.sourceKey === "governance/clinic-verification-policy"
      );
      expect(doc).toBeDefined();

      const chunks = chunkMarkdown(doc!.content, { minChars: 500, maxChars: 1000, overlapChars: 150 });
      expect(chunks.length).toBeGreaterThanOrEqual(3);

      for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThanOrEqual(400);
        expect(chunk.length).toBeLessThanOrEqual(1000);
      }

      // First chunk covers initial verification
      expect(chunks[0]).toMatch(/initial verification/i);
      // Contains 6-month reverification in subsequent chunks
      expect(chunks.some((c) => c.includes("reverification"))).toBe(true);
    });

    it("splits platform-compliance-rules into structured passages with overlapping context", () => {
      const doc = GOVERNANCE_SEED_DOCUMENTS.find(
        (d) => d.sourceKey === "governance/platform-compliance-rules"
      );
      expect(doc).toBeDefined();

      const chunks = chunkMarkdown(doc!.content, { minChars: 500, maxChars: 1000, overlapChars: 150 });
      expect(chunks.length).toBeGreaterThanOrEqual(3);

      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(1000);
      }

      // Check key compliance concepts are preserved
      expect(chunks.some((c) => c.includes("Row Level Security"))).toBe(true);
      expect(chunks.some((c) => c.includes("rag.confidential_chunks"))).toBe(true);
      expect(chunks.some((c) => c.includes("audit_logs"))).toBe(true);
    });

    it("splits subscription-tier-limits into structured passages with plan specifications", () => {
      const doc = GOVERNANCE_SEED_DOCUMENTS.find(
        (d) => d.sourceKey === "governance/subscription-tier-limits"
      );
      expect(doc).toBeDefined();

      const chunks = chunkMarkdown(doc!.content, { minChars: 500, maxChars: 1000, overlapChars: 150 });
      expect(chunks.length).toBeGreaterThanOrEqual(3);

      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(1000);
      }

      expect(chunks.some((c) => c.includes("Starter Plan"))).toBe(true);
      expect(chunks.some((c) => c.includes("Professional Plan"))).toBe(true);
      expect(chunks.some((c) => c.includes("Max AI Plan"))).toBe(true);
      expect(chunks.some((c) => c.includes("meteredAi"))).toBe(true);
    });

    it("handles chunking edge cases: empty strings, short text, and massive paragraphs", () => {
      expect(chunkMarkdown("")).toEqual([]);
      expect(chunkMarkdown("   \n\n  ")).toEqual([]);

      const short = "# Title\nShort document under 500 chars.";
      expect(chunkMarkdown(short)).toEqual([short]);

      // Massive paragraph with multiple sentences
      const sentence = "Platform Super Admin must review all compliance documents thoroughly. ";
      const longText = sentence.repeat(40); // ~2840 chars
      const longChunks = chunkMarkdown(longText, { minChars: 500, maxChars: 1000, overlapChars: 150 });

      expect(longChunks.length).toBeGreaterThanOrEqual(3);
      for (const chunk of longChunks) {
        expect(chunk.length).toBeLessThanOrEqual(1000);
      }
    });
  });

  // =========================================================================
  // 2. Vector Embedding Engine & 3072-Dimension Verification
  // =========================================================================
  describe("2. Vector Embedding Engine & Strict 3072-Dimension Verification", () => {
    it("embedPassages generates 3072-dimension vectors for all markdown chunks", async () => {
      const chunks = [
        "Passage 1: Clinic verification requires state medical council license.",
        "Passage 2: Reverification cron runs hourly and warns at 30 days.",
        "Passage 3: Max AI tier provides 2,500 credits with multi-clinic routing.",
      ];

      const vectors = await embedPassages(chunks, fakeEmbed3072);
      expect(vectors).toHaveLength(3);
      for (const vec of vectors) {
        expect(vec).toHaveLength(EMBEDDING_DIMS);
        expect(vec.every((n) => typeof n === "number" && Number.isFinite(n))).toBe(true);
      }
    });

    it("fails closed with AI_UNAVAILABLE when embedding dimension is not 3072", async () => {
      const fakeBadEmbed = async (inputs: string[]) => inputs.map(() => makeFakeVector(1536)); // Mismatched
      const doc: GovernanceDocumentInput = {
        title: "Test Policy",
        sourceKey: "governance/test-policy",
        content: "Valid markdown content ".repeat(30),
      };

      const db = createMockDb();
      await expect(
        ingestGovernanceDocument(db, doc, { embed: fakeBadEmbed })
      ).rejects.toThrow("AI_UNAVAILABLE");

      expect(db.calls).toHaveLength(0);
    });

    it("fails closed when embedding vector contains NaN or Infinity values", async () => {
      const fakeNanEmbed = async (inputs: string[]) =>
        inputs.map(() => {
          const v = makeFakeVector(3072);
          v[5] = NaN;
          return v;
        });

      const doc: GovernanceDocumentInput = {
        title: "Test Policy",
        sourceKey: "governance/test-policy",
        content: "Valid markdown content ".repeat(30),
      };

      const db = createMockDb();
      await expect(
        ingestGovernanceDocument(db, doc, { embed: fakeNanEmbed })
      ).rejects.toThrow("AI_UNAVAILABLE");

      expect(db.calls).toHaveLength(0);
    });

    it("formats vectors as valid PostgreSQL vector strings (toVec)", () => {
      const vec = [0.1, 0.25, -0.4];
      const str = toVec(vec);
      expect(str).toBe("[0.1,0.25,-0.4]");
    });
  });

  // =========================================================================
  // 3. Document Ingestion Engine (ingestGovernanceDocument & ingestAllGovernanceDocs)
  // =========================================================================
  describe("3. Ingestion Engine Handler & Approval Workflow", () => {
    it("ingests a governance document, assigns CONFIDENTIAL domain, and marks it APPROVED", async () => {
      const db = createMockDb({ upsertId: "doc-uuid-verification" });
      const doc: GovernanceDocumentInput = {
        title: "Platform Clinic Verification Policy",
        sourceKey: "governance/clinic-verification-policy",
        content: "Detailed verification rules for clinics and reverification schedules. ".repeat(20),
      };

      const result = await ingestGovernanceDocument(db, doc, { embed: fakeEmbed3072 });

      expect(result.documentId).toBe("doc-uuid-verification");
      expect(result.domain).toBe("CONFIDENTIAL");
      expect(result.approvalStatus).toBe("APPROVED");
      expect(result.sourceKey).toBe("governance/clinic-verification-policy");
      expect(result.chunkCount).toBeGreaterThanOrEqual(1);
      expect(result.chunks[0]?.embedding).toHaveLength(3072);

      // Verify RPC calls
      expect(db.calls).toHaveLength(2);
      // 1. rag_upsert_document
      const [upsertCall, reviewCall] = db.calls;
      expect(upsertCall?.fn).toBe("rag_upsert_document");
      expect(upsertCall?.args["p_domain"]).toBe("CONFIDENTIAL");
      expect(upsertCall?.args["p_clinic"]).toBeNull();
      expect(upsertCall?.args["p_source_key"]).toBe("governance/clinic-verification-policy");
      expect(upsertCall?.args["p_title"]).toBe("Platform Clinic Verification Policy");
      expect(Array.isArray(upsertCall?.args["p_chunks"])).toBe(true);

      // 2. rag_review_document
      expect(reviewCall?.fn).toBe("rag_review_document");
      expect(reviewCall?.args["p_document"]).toBe("doc-uuid-verification");
      expect(reviewCall?.args["p_status"]).toBe("APPROVED");
    });

    it("ingests all platform governance seed documents via ingestAllGovernanceDocs", async () => {
      const db = createMockDb();
      const results = await ingestAllGovernanceDocs(db, { embed: fakeEmbed3072 });

      expect(results.length).toBeGreaterThanOrEqual(3);
      for (const res of results) {
        expect(res.domain).toBe("CONFIDENTIAL");
        expect(res.approvalStatus).toBe("APPROVED");
        expect(res.chunkCount).toBeGreaterThan(0);
        for (const chunk of res.chunks) {
          expect(chunk.embedding).toHaveLength(3072);
        }
      }

      // Each doc triggers upsert + review
      expect(db.calls.length).toBe(results.length * 2);
    });

    it("rejects non-CONFIDENTIAL domain with INVALID_CLASSIFICATION", async () => {
      const db = createMockDb();
      const invalidDoc: any = {
        title: "Compromised Policy",
        sourceKey: "governance/compromised",
        domain: "CLINIC", // Disallowed for platform governance
        content: "Attempting to inject governance policy into CLINIC domain.",
      };

      await expect(
        ingestGovernanceDocument(db, invalidDoc, { embed: fakeEmbed3072 })
      ).rejects.toThrow("INVALID_CLASSIFICATION");

      expect(db.calls).toHaveLength(0);
    });

    it("rejects missing title, sourceKey, or content with INVALID_INPUT", async () => {
      const db = createMockDb();

      await expect(
        ingestGovernanceDocument(db, { title: "", sourceKey: "k", content: "c" }, { embed: fakeEmbed3072 })
      ).rejects.toThrow("INVALID_INPUT");

      await expect(
        ingestGovernanceDocument(db, { title: "t", sourceKey: "", content: "c" }, { embed: fakeEmbed3072 })
      ).rejects.toThrow("INVALID_INPUT");

      await expect(
        ingestGovernanceDocument(db, { title: "t", sourceKey: "k", content: "" }, { embed: fakeEmbed3072 })
      ).rejects.toThrow("INVALID_INPUT");

      expect(db.calls).toHaveLength(0);
    });

    it("fails closed when database upsert or review RPC rejects with error", async () => {
      const dbErrorUpsert = createMockDb({ upsertError: { message: "Not authorised" } });
      const doc: GovernanceDocumentInput = {
        title: "Test Policy",
        sourceKey: "governance/test-policy",
        content: "Content ".repeat(50),
      };

      await expect(
        ingestGovernanceDocument(dbErrorUpsert, doc, { embed: fakeEmbed3072 })
      ).rejects.toThrow("Not authorised");

      const dbErrorReview = createMockDb({ reviewError: { message: "Review failed" } });
      await expect(
        ingestGovernanceDocument(dbErrorReview, doc, { embed: fakeEmbed3072 })
      ).rejects.toThrow("Review failed");
    });
  });

  // =========================================================================
  // 4. Retrieval & Search Verification via searchKnowledgeBase and adminRagSearch
  // =========================================================================
  describe("4. Retrieval & Search Verification (CONFIDENTIAL domain)", () => {
    const sampleIndexedPassages: RagPassage[] = [
      {
        chunkId: "c1111111-1111-1111-1111-111111111111",
        documentId: "doc-uuid-verification",
        sourceKey: "governance/clinic-verification-policy",
        title: "Platform Clinic Verification Policy & Reverification Guidelines",
        content:
          "All operational clinics are subject to mandatory periodic reverification every six calendar months. Automated pg_cron worker private.run_reverification_maintenance executes hourly.",
        similarity: 0.94,
        domain: "CONFIDENTIAL",
      },
      {
        chunkId: "c2222222-2222-2222-2222-222222222222",
        documentId: "doc-uuid-compliance",
        sourceKey: "governance/platform-compliance-rules",
        title: "Platform Compliance Rules, Security Boundaries & RBAC Enforcement",
        content:
          "Vector embeddings and knowledge chunks are physically segregated into three isolated tables: rag.shared_chunks, rag.clinic_chunks, and rag.confidential_chunks.",
        similarity: 0.89,
        domain: "CONFIDENTIAL",
      },
      {
        chunkId: "c3333333-3333-3333-3333-333333333333",
        documentId: "doc-uuid-subscription",
        sourceKey: "governance/subscription-tier-limits",
        title: "Platform Subscription Tier Limits, AI Quotas & Throttling Rules",
        content:
          "Max AI Plan: Multi-clinic enabled. Allows primary owner to link additional branches under unified billing via create_additional_clinic. 2,500 AI credits per billing cycle.",
        similarity: 0.85,
        domain: "CONFIDENTIAL",
      },
    ];

    it("retrieves indexed passages immediately via searchKnowledgeBase under CONFIDENTIAL domain", async () => {
      const db = createMockDb({
        searchRows: sampleIndexedPassages.map((p) => ({
          chunk_id: p.chunkId,
          document_id: p.documentId,
          source_key: p.sourceKey,
          title: p.title,
          content: p.content,
          similarity: p.similarity,
        })),
      });

      const results = await searchKnowledgeBase(
        db,
        {
          domain: "CONFIDENTIAL",
          queryText: "How often does clinic reverification execute?",
          matchCount: 3,
          similarityThreshold: 0.5,
        },
        fakeEmbed3072
      );

      expect(results).toHaveLength(3);
      expect(results[0]?.domain).toBe("CONFIDENTIAL");
      expect(results[0]?.title).toContain("Verification Policy");
      expect(results[0]?.content).toContain("reverification");
      expect(results[0]?.similarity).toBe(0.94);

      // Verify it invoked rag_search_confidential
      const searchCall = db.calls.find((c) => c.fn === "rag_search_confidential");
      expect(searchCall).toBeDefined();
    });

    it("allows active Super Admin to query indexed governance docs via executeAdminRagSearch", async () => {
      const db = createMockSupabaseClient(
        { platform_role: "PLATFORM_ADMIN", status: "ACTIVE" },
        sampleIndexedPassages.map((p) => ({
          chunk_id: p.chunkId,
          document_id: p.documentId,
          source_key: p.sourceKey,
          title: p.title,
          content: p.content,
          similarity: p.similarity,
        }))
      );

      const searchMock = vi.fn(async () => sampleIndexedPassages);
      const synthMock = vi.fn(
        async () =>
          "Clinics undergo mandatory 6-month reverification enforced hourly by pg_cron, and Max AI provides 2,500 credits."
      );

      const result = await executeAdminRagSearch(
        db as never,
        SUPER_ADMIN_ID,
        { queryText: "What are the reverification deadlines and Max AI limits?" },
        { search: searchMock, synthesize: synthMock }
      );

      expect(result.domain).toBe("CONFIDENTIAL");
      expect(result.answer).toContain("6-month reverification");
      expect(result.sources).toHaveLength(3);
      expect(result.sources[0]?.sourceKey).toBe("governance/clinic-verification-policy");
      expect(searchMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ domain: "CONFIDENTIAL" })
      );
    });
  });

  // =========================================================================
  // 5. Security Guardrails & Non-Admin Access Prevention
  // =========================================================================
  describe("5. Security Guardrails & Non-Admin Access Prevention", () => {
    it("fails closed when non-admin roles (DOCTOR, OWNER, STAFF, PATIENT) attempt confidential search", async () => {
      const nonAdminRoles = [
        { id: DOCTOR_ID, role: "DOCTOR" },
        { id: OWNER_ID, role: "OWNER" },
        { id: STAFF_ID, role: "STAFF" },
        { id: PATIENT_ID, role: "PATIENT" },
      ];

      for (const { id, role } of nonAdminRoles) {
        const db = createMockSupabaseClient({ platform_role: role, status: "ACTIVE" });
        const searchMock = vi.fn();

        await expect(
          executeAdminRagSearch(
            db as never,
            id,
            { queryText: "Access confidential governance documentation" },
            { search: searchMock }
          )
        ).rejects.toThrow("NOT_AUTHORISED");

        expect(searchMock).not.toHaveBeenCalled();
      }
    });

    it("fails closed when clinic-scoped retrieveContext is called: never routes to CONFIDENTIAL", async () => {
      const clinicId = "11111111-1111-1111-1111-111111111111";
      const db = createMockDb();

      await retrieveContext(
        db,
        { kind: "clinic", clinicId },
        "Show clinic guidelines",
        5,
        fakeEmbed3072
      );

      const fns = db.calls.map((c) => c.fn);
      // Clinic scope only searches SHAREABLE and CLINIC
      expect(fns).toContain("rag_search_shared");
      expect(fns).toContain("rag_search_clinic");
      // Must NEVER search rag_search_confidential
      expect(fns).not.toContain("rag_search_confidential");
    });

    it("fails closed when a SUSPENDED admin attempts confidential search", async () => {
      const db = createMockSupabaseClient({ platform_role: "PLATFORM_ADMIN", status: "SUSPENDED" });
      const searchMock = vi.fn();

      await expect(
        executeAdminRagSearch(
          db as never,
          SUSPENDED_ADMIN_ID,
          { queryText: "Access confidential policies" },
          { search: searchMock }
        )
      ).rejects.toThrow("NOT_AUTHORISED");

      expect(searchMock).not.toHaveBeenCalled();
    });
  });
});

