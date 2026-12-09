/**
 * The Phoenix and Ember addresses the keeper derives. The program derives the same
 * ones and rejects anything else with a bare `InvalidParams`, so they are pinned
 * here to the accounts that exist on mainnet.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";

const EMBER_PROGRAM = new PublicKey("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
const PHOENIX_PROGRAM = new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
const SOL_PERP_MARKET = new PublicKey("71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2");

const EXPECTED_EMBER_STATE = "6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz";
const EXPECTED_EMBER_VAULT = "FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq";

/** Mirrors phoenix_cpi::ember_state_pda — seeds [phoenix_program_id, "state"]. */
function emberStatePda(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [PHOENIX_PROGRAM.toBuffer(), Buffer.from("state")],
    EMBER_PROGRAM,
  )[0];
}

/** Mirrors phoenix_cpi::ember_vault_pda — seeds [phoenix_program_id, "vault"]. */
function emberVaultPda(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [PHOENIX_PROGRAM.toBuffer(), Buffer.from("vault")],
    EMBER_PROGRAM,
  )[0];
}

describe("Phoenix/Ember PDA derivation", () => {
  test("ember state matches the account that exists on mainnet", () => {
    assert.equal(emberStatePda().toBase58(), EXPECTED_EMBER_STATE);
  });

  test("ember vault matches the account that exists on mainnet", () => {
    assert.equal(emberVaultPda().toBase58(), EXPECTED_EMBER_VAULT);
  });

  test("the phoenix program id is part of the seed, not just the deriving program", () => {
    // The regression this file exists for. Seeding on the literal alone gave:
    //   ["state"] -> 6Xqj… which does not exist on mainnet at all
    //   ["vault"] -> HJ38… which DOES exist, but is an unrelated SPL token
    //                account — a collision that looks like a valid resolution.
    // The second is why this is asserted rather than left to a runtime error.
    const bareState = PublicKey.findProgramAddressSync([Buffer.from("state")], EMBER_PROGRAM)[0];
    const bareVault = PublicKey.findProgramAddressSync([Buffer.from("vault")], EMBER_PROGRAM)[0];

    assert.notEqual(bareState.toBase58(), EXPECTED_EMBER_STATE);
    assert.notEqual(bareVault.toBase58(), EXPECTED_EMBER_VAULT);
    assert.equal(bareState.toBase58(), "6XqjGqbgrS6ZDX8HBmWArVaEewogGUSK5euSoscDb4NN");
    assert.equal(bareVault.toBase58(), "HJ3896sYv8XAZ9vesBPrB7Pjaa25hQdQKCjd4uGZ2NLy");
  });

  test("spline is derived under Phoenix, not Ember", () => {
    const spline = PublicKey.findProgramAddressSync(
      [Buffer.from("spline"), SOL_PERP_MARKET.toBuffer()],
      PHOENIX_PROGRAM,
    )[0];
    const wrongProgram = PublicKey.findProgramAddressSync(
      [Buffer.from("spline"), SOL_PERP_MARKET.toBuffer()],
      EMBER_PROGRAM,
    )[0];
    assert.notEqual(spline.toBase58(), wrongProgram.toBase58());
    assert.equal(spline.toBase58(), "EVhkquLbfm5rDRXtZu9FoyDSXX5mYq2EYU6yD8zfKEqM");
  });
});
