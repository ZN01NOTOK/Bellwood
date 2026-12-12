export function collectChangedFiles(
  gitLines: (args: string[]) => string[],
  base: string,
  committedRenames: "git-default" | "both-paths",
  options: { includeIndex?: boolean } = {},
): string[] {
  const renameArgs = committedRenames === "both-paths" ? ["--no-renames"] : [];
  const files = [
    ...gitLines(["diff", "--name-only", ...renameArgs, "-z", `${base}...HEAD`, "--"]),
    ...gitLines(["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]),
    ...(options.includeIndex ? gitLines(["diff", "--cached", "--name-only", "--no-renames", "-z", "--"]) : []),
    ...gitLines(["ls-files", "-z", "--others", "--exclude-standard"]),
  ];
  return [...new Set(files)];
}
