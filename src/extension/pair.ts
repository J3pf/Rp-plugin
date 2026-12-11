import { httpRequest, toHttpUrl } from "../shared/http.ts";

/** Exchanges a one-time pairing code for a machineId and machineToken at the relay. */
export async function pairMachine(
  relayUrl: string,
  code: string,
  body: { hostname: string; name?: string; context?: string; pubkey?: string },
): Promise<{ machineId: string; machineToken: string }> {
  const res = await httpRequest(toHttpUrl(relayUrl, "/v1/pair/machine"), {
    method: "POST",
    body: { code, ...body },
    timeoutMs: 15_000,
  });
  if (res.status !== 200 || !res.json?.machineId || !res.json?.machineToken) {
    const reason = res.json?.message || res.json?.error?.message || `http ${res.status}`;
    throw new Error(`el relay rechazó el emparejamiento (${reason})`);
  }
  return { machineId: String(res.json.machineId), machineToken: String(res.json.machineToken) };
}
