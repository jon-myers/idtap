/**
 * The voice's wasm build (HAI-Res/idtap-klatt at the commit in src/audioWorklets/KLATT_COMMIT, built by
 * scripts/build-klatt-wasm.sh). Its exports are the C API in idtap-klatt's include/idtap_klatt.h; sizes and
 * pointers are wasm32 numbers.
 */
export interface KlattExports {
  memory: WebAssembly.Memory;
  idtap_klatt_alloc(n: number): number;
  idtap_klatt_dealloc(p: number, n: number): void;
  idtap_klatt_alloc_bytes(n: number): number;
  idtap_klatt_dealloc_bytes(p: number, n: number): void;
  idtap_klatt_last_error(buf: number, cap: number): number;
  idtap_klatt_render_rows(ctrl: number, frames: number, n: number, seed: number, out: number): number;
  idtap_klatt_sing_new(json: number, len: number): number;
  idtap_klatt_sing_from_rows(rows: number, frames: number, seed: number): number;
  idtap_klatt_sing_free(s: number): void;
  idtap_klatt_sing_frames(s: number): number;
  idtap_klatt_sing_rows(s: number, out: number): number;
  idtap_klatt_sing_seek(s: number, seconds: number): number;
  idtap_klatt_sing_set_rate(s: number, speed: number, ratio: number): number;
  idtap_klatt_sing_render(s: number, out: number, n: number): number;
}

export async function instantiateKlatt(bytes: ArrayBuffer): Promise<KlattExports> {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports as unknown as KlattExports;
}
