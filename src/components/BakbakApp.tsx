"use client";

import { useState } from "react";
import { Drill } from "@/components/Drill";
import { Scene } from "@/components/Scene";
import { YourWords } from "@/components/YourWords";
import type { WordEntry } from "@/lib/words";

interface BakbakAppProps {
  apiKeyConfigured: boolean;
}

export function BakbakApp({ apiKeyConfigured }: BakbakAppProps) {
  const [stage, setStage] = useState<"drill" | "scene" | "words">("drill");
  const [prevStage, setPrevStage] = useState<"drill" | "scene">("drill");
  const [sceneWords, setSceneWords] = useState<WordEntry[]>([]);
  const [presetDrillWords, setPresetDrillWords] = useState<
    WordEntry[] | undefined
  >(undefined);
  const [runId, setRunId] = useState(0);

  const handleDrillComplete = (words: WordEntry[]) => {
    setSceneWords(words);
    setStage("scene");
  };

  const handleRestart = () => {
    setSceneWords([]);
    setPresetDrillWords(undefined);
    setRunId((n) => n + 1);
    setStage("drill");
  };

  const handleOpenWords = () => {
    if (stage === "drill" || stage === "scene") {
      setPrevStage(stage);
    }
    setStage("words");
  };

  const handlePracticeShaky = (words: WordEntry[]) => {
    setSceneWords([]);
    setPresetDrillWords(words);
    setRunId((n) => n + 1);
    setStage("drill");
  };

  if (stage === "words") {
    return (
      <YourWords
        apiKeyConfigured={apiKeyConfigured}
        onBack={() => setStage(prevStage)}
        onPracticeShaky={handlePracticeShaky}
      />
    );
  }

  if (stage === "scene") {
    return (
      <Scene
        key={`scene-${runId}`}
        apiKeyConfigured={apiKeyConfigured}
        words={sceneWords}
        onRestart={handleRestart}
        onOpenWords={handleOpenWords}
      />
    );
  }

  return (
    <Drill
      key={`drill-${runId}`}
      apiKeyConfigured={apiKeyConfigured}
      initialWords={presetDrillWords}
      onComplete={handleDrillComplete}
      onOpenWords={handleOpenWords}
    />
  );
}
