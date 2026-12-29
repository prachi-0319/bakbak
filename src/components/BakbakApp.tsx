"use client";

import { useState } from "react";
import { Drill } from "@/components/Drill";
import { Scene } from "@/components/Scene";
import type { WordEntry } from "@/lib/words";

interface BakbakAppProps {
  apiKeyConfigured: boolean;
}

export function BakbakApp({ apiKeyConfigured }: BakbakAppProps) {
  const [stage, setStage] = useState<"drill" | "scene">("drill");
  const [sceneWords, setSceneWords] = useState<WordEntry[]>([]);
  const [runId, setRunId] = useState(0);

  const handleDrillComplete = (words: WordEntry[]) => {
    setSceneWords(words);
    setStage("scene");
  };

  const handleRestart = () => {
    setSceneWords([]);
    setRunId((n) => n + 1);
    setStage("drill");
  };

  if (stage === "scene") {
    return (
      <Scene
        key={`scene-${runId}`}
        apiKeyConfigured={apiKeyConfigured}
        words={sceneWords}
        onRestart={handleRestart}
      />
    );
  }

  return (
    <Drill
      key={`drill-${runId}`}
      apiKeyConfigured={apiKeyConfigured}
      onComplete={handleDrillComplete}
    />
  );
}
