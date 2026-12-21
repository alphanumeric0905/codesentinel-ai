export function formatConfidence(value: unknown): string {
  if (value === 'high') return 'Confidence: High';
  if (value === 'medium') return 'Confidence: Medium';
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) {
    return `Confidence: ${Math.round(value * 100)}%`;
  }
  return 'Confidence unavailable';
}
