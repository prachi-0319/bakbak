import { MicTest } from "@/components/MicTest";
import { isSarvamKeyConfigured } from "@/lib/sarvam";

export const dynamic = "force-dynamic";

export default function MicCheckPage() {
  const apiKeyConfigured = isSarvamKeyConfigured();
  return <MicTest apiKeyConfigured={apiKeyConfigured} />;
}
