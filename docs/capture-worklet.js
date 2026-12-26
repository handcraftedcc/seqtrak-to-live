// Passes incoming audio to the page in blocks, numbered by frame.
const BLOCK = 1024;

class Capture extends AudioWorkletProcessor {
  #left = new Float32Array(BLOCK);
  #right = new Float32Array(BLOCK);
  #filled = 0;

  process([input]) {
    if (input.length) {
      this.#left.set(input[0], this.#filled);
      this.#right.set(input[1] ?? input[0], this.#filled);
    } else {
      this.#left.fill(0, this.#filled, this.#filled + 128);
      this.#right.fill(0, this.#filled, this.#filled + 128);
    }
    this.#filled += 128;
    if (this.#filled === BLOCK) {
      const channels = [this.#left, this.#right];
      this.port.postMessage({ end: currentFrame + 128, channels }, channels.map((c) => c.buffer));
      this.#left = new Float32Array(BLOCK);
      this.#right = new Float32Array(BLOCK);
      this.#filled = 0;
    }
    return true;
  }
}

registerProcessor("capture", Capture);
