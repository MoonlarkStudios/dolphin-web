// SPDX-License-Identifier: GPL-2.0-or-later
// Playwright installs this function in the page. Only the number of distinct
// nonuniform samples leaves the page, never pixels or fingerprints.
export function openingSampler() {
  const canvas = new OffscreenCanvas(80, 60);
  const context = canvas.getContext('2d', {willReadFrequently:true});
  const images = new Set();
  return source => {
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 0, contrast = 0;
    for (let channel = 0; channel < 3; ++channel) {
      let min = 255, max = 0;
      for (let i = channel; i < pixels.length; i += 4) {
        min = Math.min(min, pixels[i]);
        max = Math.max(max, pixels[i]);
        hash = Math.imul(hash ^ pixels[i], 16777619);
      }
      // Compare pixels within each channel. A solid color can have very
      // different red and blue components even on an entirely blank screen.
      contrast = Math.max(contrast, max - min);
    }
    if (contrast > 10) images.add(hash);
    return images.size;
  };
}
