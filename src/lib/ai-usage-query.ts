import { supabase } from "@/integrations/supabase/client";
import { parseAiUsage } from "@/lib/ai-credits";

export const aiUsageQuery = (clinicId: string) => ({
  queryKey: ["plan-state", clinicId, "ai-usage"],
  queryFn: async () => {
    const { data, error } = await (supabase.rpc as unknown as (f: string, a: object) => Promise<{ data: unknown; error: unknown }>)("clinic_ai_usage", { p_clinic: clinicId });
    if (error) throw new Error("usage");
    return parseAiUsage(data);
  },
  enabled: !!clinicId,
  staleTime: 15_000,
});
