"use client";

import { useState } from "react";
import { useVault } from "@/context/VaultContext";
import { walletApi } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Check, Plus } from "lucide-react";

export function WalletSwitcher({ onSelect }: { onSelect?: () => void }) {
  const { wallets, activeWalletId, selectWallet, loadWallets, walletError } = useVault();
  const [isAdding, setIsAdding] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [newWalletName, setNewWalletName] = useState("");
  const [newWalletType, setNewWalletType] = useState("INTERNAL");
  const [editWalletName, setEditWalletName] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const activeWallet = wallets.find((w) => w.id === activeWalletId);

  async function handleCreateWallet(e: React.FormEvent) {
    e.preventDefault();
    if (!newWalletName.trim()) return;
    setIsSubmitting(true);
    setLocalError(null);
    try {
      const created = await walletApi.create(newWalletName, newWalletType);
      await loadWallets();
      selectWallet(created.id);
      setIsAdding(false);
      setNewWalletName("");
    } catch (err: any) {
      setLocalError(err.message || "Failed to create wallet");
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleEditWallet(e: React.FormEvent) {
    e.preventDefault();
    if (!editWalletName.trim() || !activeWalletId) return;
    setIsSubmitting(true);
    setLocalError(null);
    try {
      await walletApi.update(activeWalletId, editWalletName);
      await loadWallets();
      setIsEditing(false);
    } catch (err: any) {
      setLocalError(err.message || "Failed to update wallet");
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleDeleteWallet() {
    if (!activeWalletId) return;
    setIsSubmitting(true);
    setLocalError(null);
    try {
      const result = await walletApi.delete(activeWalletId);
      if (!result.ok) {
        const body = await result.json().catch(() => null);
        throw new Error(body?.error || "Failed to delete wallet");
      }
      await loadWallets();
      setIsEditing(false);
    } catch (err: any) {
      // Show meaningful backend conflict messages as required by spec
      setLocalError(err.message || "Failed to delete wallet");
    } finally {
      setIsSubmitting(false);
    }
  }

  const walletName = activeWallet?.name ?? "Wallet";
  const deletionUnavailable = !activeWallet || activeWallet.isDefault || (activeWallet._count?.vaultItems ?? 0) > 0;

  return (
    <div className="space-y-4">
      {(localError || walletError) && <p className="rounded-btn border border-danger/25 bg-danger/10 p-3 text-sm text-danger" role="alert">{localError || walletError}</p>}
      {!isAdding && !isEditing && (
        <>
          <ul className="divide-y divide-line rounded-panel border border-line">
            {wallets.map(wallet => (
              <li key={wallet.id}>
                <button type="button"
                  onClick={() => { selectWallet(wallet.id); onSelect?.(); }}
                  aria-pressed={activeWalletId === wallet.id}
                  className={`flex min-h-12 w-full items-center justify-between gap-3 px-3 text-left text-sm ${activeWalletId === wallet.id ? "bg-selected text-accent" : "hover:bg-surface-2"}`}>
                  <span className="min-w-0 break-words font-semibold">{wallet.name}</span>
                  <span className="flex shrink-0 items-center gap-2 text-xs text-fg-muted">
                    {wallet.type === "EXTERNAL" ? "External" : "Internal"}
                    {activeWalletId === wallet.id && <Check size={16} />}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="lg" onClick={() => { setLocalError(null); setIsAdding(true); }}>
              <Plus size={16} /> Add Wallet
            </Button>
            {activeWallet && <Button type="button" variant="secondary" size="lg"
              onClick={() => { setLocalError(null); setEditWalletName(walletName); setIsEditing(true); }}>
              Edit Current Wallet
            </Button>}
          </div>
        </>
      )}

      {isAdding && (
        <form className="space-y-4" onSubmit={handleCreateWallet}>
          <h3 className="font-display text-xl font-bold">Create wallet.</h3>
          <Input label="Name" required value={newWalletName} placeholder="e.g. Work" onChange={e => setNewWalletName(e.target.value)} />
          <div>
            <label htmlFor="new-wallet-type" className="label">Wallet type</label>
            <select id="new-wallet-type" className="field min-h-11" value={newWalletType} onChange={e => setNewWalletType(e.target.value)}>
              <option value="INTERNAL">Internal</option>
              <option value="EXTERNAL">External</option>
            </select>
          </div>
          <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
            <Button type="button" variant="secondary" size="lg" onClick={() => setIsAdding(false)}>Cancel</Button>
            <Button type="submit" size="lg" isLoading={isSubmitting}>Create Wallet</Button>
          </div>
        </form>
      )}

      {isEditing && activeWallet && (
        <form className="space-y-4" onSubmit={handleEditWallet}>
          <h3 className="font-display text-xl font-bold">Edit wallet.</h3>
          <p className="text-sm text-fg-muted">{activeWallet.type === "EXTERNAL" ? "External" : "Internal"}{activeWallet.isDefault ? " · Default wallet" : ""}</p>
          <Input label="Name" required value={editWalletName} onChange={e => setEditWalletName(e.target.value)} />
          <section className="rounded-panel border border-line bg-surface-2 p-3">
            <h4 className="font-semibold">Delete wallet</h4>
            <p className="mb-2 mt-1 text-sm text-fg-muted">Only empty, non-default wallets can be deleted.</p>
            <Button type="button" variant="dangerGhost" size="lg" disabled={isSubmitting || deletionUnavailable} onClick={handleDeleteWallet}>Delete Wallet</Button>
          </section>
          <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
            <Button type="button" variant="secondary" size="lg" onClick={() => setIsEditing(false)}>Cancel</Button>
            <Button type="submit" size="lg" isLoading={isSubmitting}>Save</Button>
          </div>
        </form>
      )}
    </div>
  );
}
