import { MicTest } from "@/components/MicTest";
import { isSarvamKeyConfigured } from "@/lib/sarvam";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const apiKeyConfigured = isSarvamKeyConfigured();
  return <MicTest apiKeyConfigured={apiKeyConfigured} />;
}
