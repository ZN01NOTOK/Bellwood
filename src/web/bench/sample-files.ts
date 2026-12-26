export const CSV = [
  "Request,Status,Time (ms),Region,Provider",
  ...Array.from({ length: 1040 }, (_, n) => `refund-${900000 + n},Settled,${n + 1},Tokyo,Example Payments`),
].join("\n");

export const HTML = new Blob([`<!doctype html><title>Refunds</title><p>Loading</p><script>
  const line = document.querySelector("p");
  try {
    parent.document.title;
    line.textContent = "Parent accessible";
  } catch (error) {
    line.textContent = error.name === "SecurityError" ? "Refund settled" : error.name;
  }
</script>`], { type: "text/html" });

export function samplePdf() {
  const text = "BT /F1 15 Tf 20 300 Td (Refund settled) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 340] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const start = pdf.length;
  const count = objects.length + 1;
  pdf += `xref\n0 ${count}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return new Blob([pdf], { type: "application/pdf" });
}

// One second of silent mono PCM at 8 kHz.
export function sampleAudio() {
  const header = new Uint8Array([100, 31, 0, 0]);
  const format = new Uint8Array([16, 0, 0, 0, 1, 0, 1, 0, 64, 31, 0, 0, 64, 31, 0, 0, 1, 0, 8, 0]);
  return new Blob(["RIFF", header, "WAVEfmt ", format, "data", new Uint8Array([64, 31, 0, 0]), new Uint8Array(8000).fill(128)], { type: "audio/wav" });
}

// A short blank clip without microphone, camera or screen access.
export async function sampleVideo() {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d")!;
  const stream = canvas.captureStream();
  try {
    const recorder = new MediaRecorder(stream);
    const recorded = new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = (event) => resolve(event.data);
      recorder.onerror = reject;
    });
    recorder.start();
    for (let frame = 0; frame < 12; frame++) {
      context.clearRect(0, 0, canvas.width, canvas.height);
      await new Promise(requestAnimationFrame);
    }
    recorder.stop();
    return await recorded;
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}
