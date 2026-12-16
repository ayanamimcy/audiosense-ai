import fs from 'node:fs';

export function readArg(name: string, fallback?: string) {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (value && !value.startsWith('--')) return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing --${name}`);
}

/** Reads 16 kHz mono PCM16 WAV files, such as those written by synthesize.py. */
export function readPcm(file: string) {
  const data = fs.readFileSync(file);
  let offset = 12;
  while (data.toString('ascii', offset, offset + 4) !== 'data') {
    if (data.toString('ascii', offset, offset + 4) === 'fmt ') {
      const [format, channels, rate] = [data.readUInt16LE(offset + 8), data.readUInt16LE(offset + 10), data.readUInt32LE(offset + 12)];
      if (format !== 1 || channels !== 1 || rate !== 16000) throw new Error(`${file} must be 16 kHz mono PCM16`);
    }
    offset += 8 + data.readUInt32LE(offset + 4);
  }
  const bytes = data.subarray(offset + 8, offset + 8 + data.readUInt32LE(offset + 4));
  return new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
}
