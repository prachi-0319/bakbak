"use client";

import { useEffect, useState } from "react";
import { Drill } from "@/components/Drill";
import { Scene } from "@/components/Scene";
import { WordCountSetup } from "@/components/WordCountSetup";
import { YourWords } from "@/components/YourWords";
import {
  clampWordCount,
  DEFAULT_WORD_COUNT,
  loadWordCountPreference,
  saveWordCountPreference,
  type WordEntry,
} from "@/lib/words";

type Stage = "setup" | "drill" | "scene" | "words";

interface BakbakAppProps {
  apiKeyConfigured: boolean;
}

export function BakbakApp({ apiKeyConfigured }: BakbakAppProps) {
  const [stage, setStage] = useState<Stage>("setup");
  const [prevStage, setPrevStage] = useState<"setup" | "drill" | "scene">("setup");
  const [wordCount, setWordCount] = useState<number>(DEFAULT_WORD_COUNT);
  const [sceneWords, setSceneWords] = useState<WordEntry[]>([]);
  const [presetDrillWords, setPresetDrillWords] = useState<
    WordEntry[] | undefined
  >(undefined);
  const [runId, setRunId] = useState(0);

  useEffect(() => {
    setWordCount(loadWordCountPreference());
  }, []);

  const handleWordCountChange = (nextCount: number) => {
    const clamped = clampWordCount(nextCount);
    setWordCount(clamped);
    saveWordCountPreference(clamped);
  };

  const handleStartRun = () => {
    setSceneWords([]);
    setPresetDrillWords(undefined);
    setRunId((n) => n + 1);
    setStage("drill");
  };

  const handleDrillComplete = (words: WordEntry[]) => {
    setSceneWords(words);
    setStage("scene");
  };

  const handleRestart = () => {
    setSceneWords([]);
    setPresetDrillWords(undefined);
    setRunId((n) => n + 1);
    setStage("setup");
  };

  const handleOpenWords = () => {
    if (stage === "setup" || stage === "drill" || stage === "scene") {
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
        wordCount={wordCount}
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

  if (stage === "drill") {
    return (
      <Drill
        key={`drill-${runId}`}
        apiKeyConfigured={apiKeyConfigured}
        wordCount={wordCount}
        initialWords={presetDrillWords}
        onComplete={handleDrillComplete}
        onOpenWords={handleOpenWords}
      />
    );
  }

  return (
    <WordCountSetup
      apiKeyConfigured={apiKeyConfigured}
      wordCount={wordCount}
      onChange={handleWordCountChange}
      onStart={handleStartRun}
      onOpenWords={handleOpenWords}
    />
  );
}
