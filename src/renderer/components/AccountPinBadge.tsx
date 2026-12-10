import { Pin } from 'lucide-react';
import { useI18n } from '../i18n';

export const AccountPinBadge = ({ className }: { className: string }) => {
  const { l } = useI18n();
  return (
    <span className={className} role="img" aria-label={l('Аккаунт закреплён', 'Account pinned')}>
      <Pin size={11} aria-hidden="true" />
    </span>
  );
};
