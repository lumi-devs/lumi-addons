import type { ModuleServices } from "@lumi/module-kit";

export const EconomyCapability = "economy";

export interface EconomyLedgerEntry {
  type: string;
  description?: string | null;
}

export interface EconomyCapabilityApi {
  debit(
    guildId: string,
    userId: string,
    amount: bigint,
    options?: { ledger?: EconomyLedgerEntry },
  ): Promise<boolean>;
  credit(
    guildId: string,
    userId: string,
    amount: bigint,
    options?: { ledger?: EconomyLedgerEntry },
  ): Promise<void>;
  refund(
    guildId: string,
    userId: string,
    amount: bigint,
    ledger?: EconomyLedgerEntry,
  ): Promise<void>;
}

// The ledger belongs to the economy module; a missing provider must fail loudly.
export function economyLedger(services: ModuleServices): EconomyCapabilityApi {
  const ledger =
    services.capabilities?.get<EconomyCapabilityApi>(EconomyCapability);
  if (!ledger) {
    throw new Error(
      "Economy Games needs the economy module installed and enabled to move coins.",
    );
  }
  return ledger;
}
