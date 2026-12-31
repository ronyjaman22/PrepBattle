// Makes the picture of a question small enough for a phone to keep.

const [WIDE, HIGH, MOST] = [1000, 1400, 90000];

/** [blob] cut by [crop] (shares of its sides: left, top, right, bottom), on white, as { bytes, type }. */
export async function smallPicture(blob, [left, top, right, bottom] = [0, 0, 0, 0]) {
  const image = await createImageBitmap(blob);
  const [x, y] = [image.width * left, image.height * top];
  const [w, h] = [image.width * (1 - left - right), image.height * (1 - top - bottom)];
  let scale = Math.min(1, WIDE / w, HIGH / h);
  for (let quality = 0.9; ; quality -= 0.1) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const pen = canvas.getContext("2d");
    pen.fillStyle = "#fff"; // or black lines would vanish on a dark screen
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.imageSmoothingQuality = "high";
    pen.drawImage(image, x, y, w, h, 0, 0, canvas.width, canvas.height);
    const made = await new Promise((done) => canvas.toBlob(done, "image/webp", quality));
    if (made.size <= MOST || quality < 0.45) return { bytes: new Uint8Array(await made.arrayBuffer()), type: made.type };
    if (quality < 0.75) scale *= 0.8;
  }
}

const LONGEST = 3200;
/** A photo of a notice as a JPEG large enough to read, whatever kind it came as. */
export async function pagePicture(file) {
  const picture = await createImageBitmap(file);
  try {
    if (Math.min(picture.width, picture.height) < 700) throw new RangeError("small");
    const scale = Math.min(1, LONGEST / Math.max(picture.width, picture.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(picture.width * scale);
    canvas.height = Math.round(picture.height * scale);
    const pen = canvas.getContext("2d");
    pen.fillStyle = "#fff";
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.drawImage(picture, 0, 0, canvas.width, canvas.height);
    return await new Promise((done, fail) => canvas.toBlob((b) => (b ? done(b) : fail(new Error("no picture"))), "image/jpeg", 0.9));
  } finally {
    picture.close();
  }
}
