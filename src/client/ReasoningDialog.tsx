import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy, LoaderCircle } from 'lucide-react';
import type { Message, ReasoningPage } from '../shared/types';
import { fetchReasoningPage } from './api';
import { Button, Markdown, Modal } from './components';
import { useApp } from './context';

export type ReasoningPhase = 'streaming' | 'complete' | 'interrupted' | 'unconfirmed';

const POLL_MS = 350;
const MAX_DISPLAY_UNITS = 4 * 1024 * 1024;
const MARKDOWN_UNITS = 64 * 1024;

interface ReaderState {
  text: string;
  total: number;
  truncated: boolean;
  ready: boolean;
  error?: string;
}

const empty: ReaderState = { text: '', total: 0, truncated: false, ready: false };

function validPage(page: ReasoningPage, offset: number): boolean {
  return (
    typeof page.text === 'string' &&
    page.offset === offset &&
    Number.isSafeInteger(page.nextOffset) &&
    Number.isSafeInteger(page.totalLength) &&
    page.nextOffset === offset + page.text.length &&
    page.nextOffset <= page.totalLength &&
    page.totalLength <= MAX_DISPLAY_UNITS &&
    typeof page.truncated === 'boolean' &&
    page.hasMore === (page.nextOffset < page.totalLength) &&
    (!page.hasMore || page.nextOffset > offset)
  );
}

/** Mounted only while the owner is viewing this message. No global full-text cache. */
export function ReasoningDialog({
  message,
  phase,
  onClose,
}: {
  message: Message;
  phase: ReasoningPhase;
  onClose: () => void;
}) {
  const { t, toast, connected } = useApp();
  const [state, setState] = useState<ReaderState>(empty);
  const [retry, setRetry] = useState(0);
  const [copied, setCopied] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const target = useRef({ length: 0, truncated: false, phase });
  target.current = {
    length: message.reasoningLength ?? message.reasoning?.length ?? 0,
    truncated: Boolean(message.reasoningTruncated),
    phase,
  };
  useEffect(() => {
    if (connected === false) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let text = '';
    let total = 0;
    let truncated = false;
    let ready = false;
    let lastReadAt = 0;
    // On retry or reconnect start from zero rather than append to an uncertain
    // previous response. Only one request chain is alive for this message.
    setState(empty);
    const tick = async () => {
      if (abort.signal.aborted) return;
      try {
        const needsRead =
          !ready ||
          target.current.length > text.length ||
          target.current.truncated !== truncated ||
          target.current.phase === 'streaming' || Date.now() - lastReadAt >= 60_000;
        if (needsRead) {
          let page: ReasoningPage;
          do {
            const offset = text.length;
            page = await fetchReasoningPage(message.id, offset, abort.signal);
            lastReadAt = Date.now();
            if (abort.signal.aborted) return;
            if (!validPage(page, offset)) throw new Error('Invalid reasoning page');
            text += page.text;
            total = page.totalLength;
            truncated = page.truncated;
            // Yield after each network response; never concatenate a page twice.
            ready = true;
            if (page.hasMore) setState({ text, total, truncated, ready });
          } while (page.hasMore);
          setState({ text, total, truncated, ready });
        }
        timer = setTimeout(() => void tick(), POLL_MS);
      } catch {
        if (!abort.signal.aborted)
          setState({ text, total, truncated, ready, error: 'read_failed' });
      }
    };
    void tick();
    return () => {
      abort.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [message.id, connected, retry]);

  useLayoutEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [state.text]);
  useEffect(() => setCopied(false), [state.text]);

  const caughtUp =
    state.ready &&
    state.text.length === state.total &&
    state.text.length >= target.current.length &&
    connected !== false &&
    !state.error;
  const raw = state.text.length > MARKDOWN_UNITS;
  const phaseLabel =
    phase === 'streaming'
      ? t('受信中', 'Streaming')
      : phase === 'interrupted'
        ? t('中断', 'Interrupted')
        : phase === 'unconfirmed' || connected === false
          ? t('接続待ち', 'Connection lost')
          : t('完了', 'Complete');

  return (
    <Modal title={t('モデルの推論', 'Model reasoning')} className="reasoning-reader-modal" onClose={onClose}>
      <div className="reasoning-reader-toolbar">
        <span role="status">
          {phaseLabel} · {state.text.length.toLocaleString()} / {Math.max(state.total, target.current.length).toLocaleString()}
        </span>
        <Button
          type="button"
          icon={copied ? Check : Copy}
          disabled={!caughtUp}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(state.text);
              setCopied(true);
            } catch {
              toast(t('コピーできませんでした。', 'Could not copy reasoning.'), 'error');
            }
          }}
        >
          {copied ? t('コピー済み', 'Copied') : t('全文コピー', 'Copy full text')}
        </Button>
      </div>
      {state.error && (
        <div className="reasoning-reader-warning" role="alert">
          {t('推論を読み込めませんでした。取得済みの部分は保持しています。', 'Could not read reasoning. Loaded text is retained.')}
          <Button type="button" onClick={() => setRetry((value) => value + 1)}>
            {t('再試行', 'Retry')}
          </Button>
        </div>
      )}
      {(state.truncated || message.reasoningTruncated) && (
        <p className="reasoning-reader-warning">
          {t('保存上限または以前の切り捨てにより、一部の推論が保存されていません。', 'Some reasoning was not saved because of a storage limit or earlier truncation.')}
        </p>
      )}
      {raw && <p className="reasoning-reader-note">{t('長い推論は負荷を抑えるため原文表示します。', 'Long reasoning is displayed as source text to reduce rendering cost.')}</p>}
      {!state.ready && !state.error && connected !== false && (
        <p role="status" className="reasoning-reader-note"><LoaderCircle className="spin" size={14} /> {t('読み込み中', 'Loading')}</p>
      )}
      <div
        className="reasoning-reader-scroll"
        ref={scroll}
        tabIndex={0}
        aria-label={t('推論全文', 'Full reasoning')}
        onScroll={(event) => {
          const element = event.currentTarget;
          follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 35;
        }}
      >
        {raw ? <pre>{state.text}</pre> : <Markdown>{state.text}</Markdown>}
      </div>
    </Modal>
  );
}
