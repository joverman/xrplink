import { store } from "../src/store.js";
import { DEMO_RECEIPT_ATTESTATION, DEMO_RECEIPT_TX_HASH } from "../src/demo-receipt.js";

async function main() {
  const a = await store.createAttestation(DEMO_RECEIPT_TX_HASH);
  await store.updateAttestation(a.id, {
    roundId: DEMO_RECEIPT_ATTESTATION.roundId,
    abiEncodedRequest: DEMO_RECEIPT_ATTESTATION.abiEncodedRequest,
    proof: DEMO_RECEIPT_ATTESTATION.proof,
    status: "verified",
    verifiedTxHash: DEMO_RECEIPT_ATTESTATION.verifiedTxHash,
  });
  console.log("Seeded attestation:", a.id, "for tx:", DEMO_RECEIPT_TX_HASH);
}

main().catch(console.error);
