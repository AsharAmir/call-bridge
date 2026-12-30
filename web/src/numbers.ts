/** Digits and a leading +, or null if this cannot be dialed or texted (for example the sender "JAZZ"). */
export function dialable(input: string): string | null {
  const s = input.replace(/[\s().-]/g, "");
  return /^\+?[0-9*#]{2,20}$/.test(s) ? s : null;
}

/** Groups 0300 1234567 and +92 300 1234567 as one conversation. */
export function threadKey(address: string): string {
  const n = dialable(address);
  if (!n) return address.trim().toLowerCase();
  const digits = n.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits || n;
}

/** The Linphone link that makes the Android dial `number`, or null if either side is unusable. */
export function callLink(gateway: string, number: string): string | null {
  const n = dialable(number);
  if (!n || !/^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(gateway)) return null;
  // "#" would end the link early, and "*" codes can change settings on the SIM.
  return /[*#]/.test(n) ? null : `sip:${gateway}?X-VSA-Dial=${n}`;
}

const GSM = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;

/** How many texts the carrier will charge for. Urdu and emoji fit far fewer characters. */
export function segments(body: string): number {
  if (!body) return 0;
  if (GSM.test(body)) {
    const len = body.length + (body.match(/[\^{}\\[~\]|€]/g)?.length ?? 0);
    return len <= 160 ? 1 : Math.ceil(len / 153);
  }
  return body.length <= 70 ? 1 : Math.ceil(body.length / 67);
}
