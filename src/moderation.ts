const moderationPatterns: Array<[RegExp, string]> = [
  [/\bguaranteed\s+(?:profit|returns?)\b/i, "guaranteed financial returns"],
  [
    /\b(?:risk[- ]free|no[- ]risk)\s+(?:investment|profit|returns?)\b/i,
    "risk-free investment claim",
  ],
  [/\b(?:cash\s*app|cashapp)\s+flip(?:ping)?\b/i, "cash app flipping offer"],
  [
    /\b(?:double|triple)\s+your\s+(?:money|cash|investment)\b/i,
    "promise to multiply money",
  ],
  [
    /\b(?:wire\s+transfer|gift\s+card|crypto(?:currency)?)\s+(?:fee|deposit|payment)\b/i,
    "unusual payment request",
  ],
  [
    /\b(?:pay|send|transfer)\s+(?:an?\s+)?(?:upfront|processing|release)\s+fee\b/i,
    "advance-fee request",
  ],
  [
    /\b(?:urgent|act\s+now|limited\s+time).{0,50}\b(?:payment|deposit|fee)\b/i,
    "urgent payment pressure",
  ],
  [
    /\bclick\s+(?:here|this\s+link)\s+to\s+(?:claim|win|receive)\b/i,
    "external prize claim request",
  ],
  [
    /\b(?:verify|confirm)\s+(?:your\s+)?account.{0,50}\b(?:password|verification\s+code|sign[- ]in)\b/i,
    "account credential request",
  ],
  [
    /\b(?:send|share|tell\s+me)\s+(?:your\s+)?(?:password|verification\s+code|2fa\s+code)\b/i,
    "credential or verification-code request",
  ],
];

export function detectModerationSignals(text: string): string[] {
  if (!text) return [];
  return moderationPatterns
    .filter(([pattern]) => pattern.test(text))
    .map(([, label]) => label);
}
