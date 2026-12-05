export const FINDING_MARKER_PATTERN = /<!-- k8owl:finding (\{.*?\}) -->/gs;

export const META_MARKER_PATTERN = /<!-- k8owl:meta (\{.*?\}) -->/gs;

export type MetaValue = string | number | string[];

export function renderMetaMarker(meta: Record<string, MetaValue>): string {
  return `<!-- k8owl:meta ${JSON.stringify(meta)} -->`;
}

export function renderFindingMarker(severity: string, confidence: number): string {
  return `<!-- k8owl:finding ${JSON.stringify({ severity, confidence })} -->`;
}

export function parseFindingMarker(
  body: string | null | undefined,
): { severity: string; confidence: number } | null {
  const match = [...(body ?? '').matchAll(FINDING_MARKER_PATTERN)].at(-1);
  if (!match) return null;
  try {
    const meta = JSON.parse(match[1]!);
    if (typeof meta.severity === 'string' && typeof meta.confidence === 'number') {
      return { severity: meta.severity, confidence: meta.confidence };
    }
  } catch {
    // A corrupted marker only loses this thread's calibration data point.
  }
  return null;
}

export const RESOLUTION_ACCEPTED_MARKER = '<!-- k8owl:resolution-accepted -->';

/** Remove markers before a body is quoted into a prompt or summary. */
export function stripFindingMarkers(body: string): string {
  return body.replace(FINDING_MARKER_PATTERN, '').trimEnd();
}
