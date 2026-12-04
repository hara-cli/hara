/** Match one path segment with *, ? using the classic greedy wildcard algorithm. No RegExp is built
 * from model input, so repeated wildcard constructs cannot trigger regex backtracking. */
function matchGlobSegment(pattern: string, value: string): boolean {
  let patternAt = 0;
  let valueAt = 0;
  let starAt = -1;
  let starValueAt = -1;
  while (valueAt < value.length) {
    if (patternAt < pattern.length && (pattern[patternAt] === "?" || pattern[patternAt] === value[valueAt])) {
      patternAt++;
      valueAt++;
    } else if (patternAt < pattern.length && pattern[patternAt] === "*") {
      while (pattern[patternAt] === "*") patternAt++;
      starAt = patternAt;
      starValueAt = valueAt;
    } else if (starAt >= 0) {
      patternAt = starAt;
      valueAt = ++starValueAt;
    } else {
      return false;
    }
  }
  while (pattern[patternAt] === "*") patternAt++;
  return patternAt === pattern.length;
}

/** Standard path glob semantics: ** as a whole segment crosses directories, while * and ? stay within
 * one segment. The greedy ** checkpoint consumes path segments monotonically and remains bounded. */
export function matchesGlob(pattern: string, value: string): boolean {
  const patternParts = pattern.split("/");
  const valueParts = value.split("/");
  let patternAt = 0;
  let valueAt = 0;
  let globstarAt = -1;
  let globstarValueAt = -1;
  while (valueAt < valueParts.length) {
    if (patternAt < patternParts.length && patternParts[patternAt] !== "**" && matchGlobSegment(patternParts[patternAt], valueParts[valueAt])) {
      patternAt++;
      valueAt++;
    } else if (patternParts[patternAt] === "**") {
      while (patternParts[patternAt] === "**") patternAt++;
      globstarAt = patternAt;
      globstarValueAt = valueAt;
    } else if (globstarAt >= 0) {
      patternAt = globstarAt;
      valueAt = ++globstarValueAt;
    } else {
      return false;
    }
  }
  while (patternParts[patternAt] === "**") patternAt++;
  return patternAt === patternParts.length;
}
