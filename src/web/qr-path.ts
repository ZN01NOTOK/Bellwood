import qrcode from "qrcode-generator";

export function qrModules(text: string): boolean[][] {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  return Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, col) => qr.isDark(row, col)));
}

const QUIET_ZONE = 4;

function modulesPath(modules: boolean[][]): string {
  const parts: string[] = [];
  modules.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < row.length && row[x]) x++;
      parts.push(`M${start + QUIET_ZONE} ${y + QUIET_ZONE}h${x - start}v1h-${x - start}z`);
    }
  });
  return parts.join("");
}

/** The dark squares as one path, and the side of the square that holds them with the white rim a scanner needs. */
export function qrPath(text: string): { side: number; d: string } {
  const modules = qrModules(text);
  return { side: modules.length + QUIET_ZONE * 2, d: modulesPath(modules) };
}
