import { Check, UserRoundPlus } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { Tooltip } from './Tooltip';

interface Cs2FriendCodeButtonProps {
  code: string;
  onCopy: (code: string) => Promise<boolean>;
}

export const Cs2FriendCodeButton = ({ code, onCopy }: Cs2FriendCodeButtonProps) => {
  const { l } = useI18n();
  const title = l('Скопировать код CS2', 'Copy CS2 friend code');
  const [copied, setCopied] = useState(false);
  const feedbackRef = useRef<{ timer?: ReturnType<typeof setTimeout> } | null>(null);

  useLayoutEffect(() => {
    const feedback: NonNullable<typeof feedbackRef.current> = {};
    feedbackRef.current = feedback;
    setCopied(false);
    return () => {
      feedbackRef.current = null;
      clearTimeout(feedback.timer);
    };
  }, [code]);

  const handleCopy = async () => {
    const feedback = feedbackRef.current;
    if (!feedback || !(await onCopy(code)) || feedbackRef.current !== feedback) return;
    clearTimeout(feedback.timer);
    setCopied(true);
    feedback.timer = setTimeout(() => setCopied(false), 1400);
  };

  return (
    <Tooltip title={title} description={<span className="mono">{code}</span>}>
      <button
        type="button"
        className="guard-cs2-code"
        aria-label={`${title}: ${code}`}
        onClick={() => void handleCopy()}
      >
        {copied ? <Check size={13.5} style={{ color: 'var(--ok)' }} /> : <UserRoundPlus size={13.5} />}
        <span className="mono">{code}</span>
      </button>
    </Tooltip>
  );
};
