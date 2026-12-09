export function VaultMark({ className }: { className?: string }) {
  return <img src="/brand/sentinel-mark.svg" alt="" width={36} height={36} className={className} />;
}

export function VaultMotif() {
  return (
    <div className="vault-motif" aria-hidden="true">
      <div className="vault-motif-frame">
        <div className="vault-motif-frame vault-motif-accent">
          <div className="vault-motif-frame">
            <div className="vault-motif-frame">
              <VaultMark />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
