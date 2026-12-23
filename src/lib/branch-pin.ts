/** Hash a branch attendance PIN so QR codes and packages never carry it in clear text. */
export async function hashBranchPin(pin: string): Promise<string> {
  const data = new TextEncoder().encode(pin.trim());
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export async function branchPinMatches(
  input: string,
  pin?: string,
  pinHash?: string
): Promise<boolean> {
  const typed = input.trim();
  if (!typed) return false;
  if (pinHash) {
    return (await hashBranchPin(typed)) === pinHash;
  }
  // Printed QR codes from older versions still carry the PIN in the payload.
  return !!pin && typed === pin;
}
