import { BakbakApp } from "@/components/BakbakApp";
import { isSarvamKeyConfigured } from "@/lib/sarvam";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const apiKeyConfigured = isSarvamKeyConfigured();
  return <BakbakApp apiKeyConfigured={apiKeyConfigured} />;
}
