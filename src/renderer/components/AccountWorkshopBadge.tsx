import { ShieldCheck } from 'lucide-react';
import { useI18n } from '../i18n';
import { Tooltip } from './Tooltip';

export const AccountWorkshopBadge = () => {
  const { l } = useI18n();
  const title = l('Всегда без отписки от Мастерской', 'Always keep Workshop subscriptions');
  return (
    <Tooltip title={title}>
      <span className="acc-workshop-badge" role="img" aria-label={title}>
        <ShieldCheck size={12} aria-hidden="true" />
      </span>
    </Tooltip>
  );
};
