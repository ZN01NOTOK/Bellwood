/** Saves a file under its own name, for a menu row, which cannot be a link itself. */
export function downloadFile({ url, name }: { url: string; name: string }): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
}
