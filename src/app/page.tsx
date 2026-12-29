import { Drill } from "@/components/Drill";
import { isSarvamKeyConfigured } from "@/lib/sarvam";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const apiKeyConfigured = isSarvamKeyConfigured();
  return <Drill apiKeyConfigured={apiKeyConfigured} />;
}
