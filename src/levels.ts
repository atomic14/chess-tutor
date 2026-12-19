// Engine strength levels. Shared by the server and the board UI (no Node imports here).

export interface StrengthLevel {
  level: number;
  label: string;
  depth: number;
  multiPv: number;
  temperatureCp: number;
}

export const LEVELS: StrengthLevel[] = [
  { level: 1, label: "New player", depth: 6, multiPv: 12, temperatureCp: 260 },
  { level: 2, label: "Beginner", depth: 7, multiPv: 10, temperatureCp: 170 },
  { level: 3, label: "Casual", depth: 8, multiPv: 8, temperatureCp: 110 },
  { level: 4, label: "Club novice", depth: 9, multiPv: 6, temperatureCp: 70 },
  { level: 5, label: "Improving", depth: 10, multiPv: 5, temperatureCp: 45 },
  { level: 6, label: "Club player", depth: 11, multiPv: 4, temperatureCp: 28 },
  { level: 7, label: "Strong club", depth: 12, multiPv: 3, temperatureCp: 15 },
  { level: 8, label: "Expert", depth: 14, multiPv: 2, temperatureCp: 6 },
  { level: 9, label: "Master", depth: 16, multiPv: 1, temperatureCp: 0 },
  { level: 10, label: "Full strength", depth: 20, multiPv: 1, temperatureCp: 0 },
];

export function levelInfo(level: number): StrengthLevel {
  return LEVELS[Math.min(Math.max(Math.round(level), 1), LEVELS.length) - 1];
}
