import { createContext, useContext, useLayoutEffect, type Dispatch, type SetStateAction } from "react";
import type { Billing } from "@/lib/api";

export interface BillingContextValue {
  billing?: Billing;
  canAddCredit: boolean;
  reloadBilling?: () => void;
}

export const BillingContext = createContext<BillingContextValue>({ canAddCredit: true });
export const useBillingContext = () => useContext(BillingContext);

/** A notice beside the blocked action takes the place of the shell's balance notice while mounted. */
export const CreditNoticeContext = createContext<Dispatch<SetStateAction<number>> | undefined>(undefined);

export function useLocalCreditNotice(visible = true) {
  const setCount = useContext(CreditNoticeContext);
  useLayoutEffect(() => {
    if (!visible || !setCount) return;
    setCount(count => count + 1);
    return () => setCount(count => count - 1);
  }, [setCount, visible]);
}
