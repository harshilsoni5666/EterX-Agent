import { Key } from 'lucide-react';

// These are checked-in brand assets from the providers or established brand libraries.
const PROVIDER_ICON_PATH: Record<string, string> = {
  gemini: '/icons/providers/gemini.svg',
  openai: '/icons/providers/openai.svg',
  codex: '/icons/providers/openai.svg',
  antigravity: '/icons/providers/antigravity.png',
  'claude-code': '/icons/files/claude.svg',
  'grok-build': '/icons/providers/grok.svg',
  anthropic: '/icons/providers/anthropic.svg',
  grok: '/icons/providers/grok.svg',
  deepseek: '/icons/providers/deepseek.ico',
  mistral: '/icons/providers/mistral.ico',
  groq: '/icons/providers/groq.svg',
  cerebras: '/icons/providers/cerebras.svg',
  sambanova: '/icons/providers/sambanova.ico',
  together: '/icons/providers/together-favicon.ico',
  fireworks: '/icons/providers/fireworks.ico',
  openrouter: '/icons/providers/openrouter.svg',
  perplexity: '/icons/providers/perplexity.svg',
  cohere: '/icons/providers/cohere.ico',
  deepinfra: '/icons/providers/deepinfra.ico',
  replicate: '/icons/providers/replicate.svg',
  novita: '/icons/providers/novita.ico',
  huggingface: '/icons/providers/huggingface.ico',
  elevenlabs: '/icons/providers/elevenlabs.svg',
  deepgram: '/icons/providers/deepgram.ico',
  hume: '/icons/providers/hume.ico',
  cartesia: '/icons/providers/cartesia.ico',
  playht: '/icons/providers/playht.ico',
  ollama: '/icons/providers/ollama.svg',
  lmstudio: '/icons/providers/lmstudio.ico',
  vllm: '/icons/providers/vllm.ico',
  llamacpp: '/icons/providers/llamacpp.svg',
  cloudflare: '/icons/providers/cloudflare.svg',
  nvidia: '/icons/providers/nvidia.ico',
  qwen: '/icons/providers/qwen.svg',
  mimo: '/icons/providers/mimo.ico',
  tokenhub: '/icons/providers/tokenhub.ico',
  zai: '/icons/providers/zai.svg',
  kimi: '/icons/providers/kimi.ico',
  stepfun: '/icons/providers/stepfun.svg',
  minimax: '/icons/providers/minimax.ico',
  ollamacloud: '/icons/providers/ollama.svg',
  arcee: '/icons/providers/arcee.ico',
  gmi: '/icons/providers/gmi.ico',
  kilo: '/icons/providers/kilo.ico',
  opencode: '/icons/providers/opencode.svg',
  upstage: '/icons/providers/upstage.png',
  custom: '/icons/providers/custom.svg',
};

const NEUTRAL_ICON_COLOR = 'var(--provider-icon-neutral, var(--settings-text, #E4E4E7))';

const PROVIDER_ICON_COLOR: Record<string, string> = {
  openai: NEUTRAL_ICON_COLOR,
  codex: NEUTRAL_ICON_COLOR,
  anthropic: '#D97757',
  'claude-code': '#D97757',
  grok: NEUTRAL_ICON_COLOR,
  'grok-build': NEUTRAL_ICON_COLOR,
  cursor: NEUTRAL_ICON_COLOR,
  deepseek: '#5786FE',
  mistral: '#FA520F',
  groq: '#F55036',
  openrouter: '#94A3B8',
  perplexity: '#1FB8CD',
  replicate: '#A3A3A3',
  elevenlabs: NEUTRAL_ICON_COLOR,
  ollama: NEUTRAL_ICON_COLOR,
  vllm: '#30A2FF',
  llamacpp: '#A6CE39',
  cloudflare: '#F38020',
  qwen: '#6950EF',
  kimi: '#F2488C',
  minimax: '#E73562',
  ollamacloud: NEUTRAL_ICON_COLOR,
  opencode: '#22C55E',
  custom: '#607D8B',
};

const PROVIDER_ICON_INTRINSIC_COLOR = new Set(['gemini', 'groq', 'cerebras', 'llamacpp', 'stepfun', 'zai', 'custom']);

const PROVIDER_ICON_MASK_SIZE: Record<string, string> = {
  gemini: '76%',
  mistral: '82%',
  openai: '88%',
  codex: '88%',
  openrouter: '84%',
  groq: '86%',
  anthropic: '84%',
  llamacpp: '92% auto',
};

// Core brand marks rendered as inline vectors so they never break on CSS mask
// shorthand parsing, always stay razor-sharp, and follow theme contrast cleanly.
function InlineProviderSvg({ provider, className, color }: { provider: string; className: string; color?: string }) {
  const resolvedColor = color ?? PROVIDER_ICON_COLOR[provider] ?? NEUTRAL_ICON_COLOR;
  const style = { color: resolvedColor };

  if (provider === 'openai' || provider === 'codex') {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className={`shrink-0 ${className}`} style={style}>
        <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
      </svg>
    );
  }

  if (provider === 'claude-code') {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor" className={`shrink-0 ${className}`} style={style}>
        <path d="M3.75 10.31 6.5 8.77l.04-.14-.04-.07h-.14l-.46-.03-1.57-.04-1.38-.07-1.33-.07-.34-.07L1 7.86l.03-.21.28-.18.4.03.89.07 1.33.08.97.06 1.43.16h.22l.03-.1-.07-.05-.06-.06-1.39-.92-1.48-.98-.79-.57-.42-.28-.2-.28-.1-.6.39-.41.52.04.12.03.52.4 1.12.86L6.2 6.04l.2.17.09-.06.01-.04-.1-.15-.76-1.46-.85-1.46-.37-.6-.1-.36a1 1 0 0 1-.06-.42l.42-.59.25-.07.6.08.22.2.36.84.58 1.3.9 1.77.29.53.14.47.04.14h.1v-.07l.07-1 .14-1.22.14-1.57.04-.45.23-.53.42-.28.36.15.28.41-.04.25-.16 1.08-.36 1.7-.21 1.14h.12l.14-.15.58-.76.97-1.2.42-.5.5-.51.32-.25h.6l.44.66-.2.68-.61.79-.52.65-.74 1-.45.8.04.05h.1l1.68-.36.9-.16 1.06-.18.5.23.05.22-.2.48-1.15.28-1.34.28-2 .46-.04.01.03.04.9.09.4.03h.94l1.77.14.46.28.27.37-.04.28-.72.37-.95-.23-2.24-.53-.76-.18h-.11v.06l.64.63L12 10.86l1.48 1.35.07.34-.18.28-.2-.03-1.29-.98-.5-.42-1.12-.95h-.07v.1l.25.38 1.37 2.05.07.63-.1.2-.36.14-.38-.08-.8-1.12-.85-1.26-.66-1.15-.07.05-.4 4.23-.19.21-.42.17-.35-.28-.2-.42.2-.87.23-1.12.18-.9.17-1.1.1-.36v-.03h-.1l-.84 1.16-1.27 1.72-1 1.07-.24.1-.42-.22.04-.39.22-.32 1.4-1.8.84-1.1.57-.64-.02-.07h-.04l-3.7 2.4-.66.09-.28-.28.03-.42.14-.14 1.12-.77z" />
      </svg>
    );
  }

  if (provider === 'anthropic') {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className={`shrink-0 ${className}`} style={style}>
        <path d="M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z" />
      </svg>
    );
  }

  if (provider === 'cursor') {
    return (
      <svg aria-hidden="true" viewBox="0 0 466.73 532.09" fill="currentColor" className={`shrink-0 ${className}`} style={style}>
        <path d="M457.43,125.94L244.42,2.96c-6.84-3.95-15.28-3.95-22.12,0L9.3,125.94c-5.75,3.32-9.3,9.46-9.3,16.11v247.99c0,6.65,3.55,12.79,9.3,16.11l213.01,122.98c6.84,3.95,15.28,3.95,22.12,0l213.01-122.98c5.75-3.32,9.3-9.46,9.3-16.11v-247.99c0-6.65-3.55-12.79-9.3-16.11h-.01ZM444.05,151.99l-205.63,356.16c-1.39,2.4-5.06,1.42-5.06-1.36v-233.21c0-4.66-2.49-8.97-6.53-11.31L24.87,145.67c-2.4-1.39-1.42-5.06,1.36-5.06h411.26c5.84,0,9.49,6.33,6.57,11.39h-.01Z" />
      </svg>
    );
  }

  if (provider === 'grok' || provider === 'grok-build') {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className={`shrink-0 ${className}`} style={style}>
        <path d="M6.469 8.776L16.512 23h-4.464L2.005 8.776H6.47zm-.004 7.9l2.233 3.164L6.467 23H2l4.465-6.324zM22 2.582V23h-3.659V7.764L22 2.582zM22 1l-9.952 14.095-2.233-3.163L17.533 1H22z" />
      </svg>
    );
  }

  return null;
}

const INLINE_SVG_PROVIDERS = new Set(['openai', 'codex', 'claude-code', 'anthropic', 'cursor', 'grok', 'grok-build']);

export function ProviderIconAsset({ provider, className = 'h-4 w-4', color }: {
  provider: string;
  className?: string;
  color?: string;
}) {
  if (INLINE_SVG_PROVIDERS.has(provider)) {
    return <InlineProviderSvg provider={provider} className={className} color={color} />;
  }
  const iconPath = PROVIDER_ICON_PATH[provider];
  if (!iconPath) return <Key aria-hidden="true" className={`shrink-0 ${className}`} />;
  if (/\.(?:ico|png|jpe?g|webp)$/i.test(iconPath) || PROVIDER_ICON_INTRINSIC_COLOR.has(provider)) {
    return <img aria-hidden="true" alt="" className={`shrink-0 object-contain ${className}`} src={iconPath} />;
  }
  const maskUrl = `url(${iconPath})`;
  const maskSize = PROVIDER_ICON_MASK_SIZE[provider] || 'contain';
  return (
    <span
      aria-hidden="true"
      className={`inline-block shrink-0 ${className}`}
      style={{
        color: color ?? PROVIDER_ICON_COLOR[provider] ?? NEUTRAL_ICON_COLOR,
        backgroundColor: 'currentColor',
        WebkitMaskImage: maskUrl,
        maskImage: maskUrl,
        WebkitMaskPosition: 'center',
        maskPosition: 'center',
        WebkitMaskSize: maskSize,
        maskSize: maskSize,
        WebkitMaskRepeat: 'no-repeat',
        maskRepeat: 'no-repeat',
      }}
    />
  );
}

export function ModelProviderIconAsset({ provider, className = 'h-4 w-4' }: {
  provider: string;
  className?: string;
}) {
  const monochrome = provider === 'openai' || provider === 'codex';
  const modelIconClass = monochrome ? `${className} eterx-openai-model-provider-icon` : className;
  return <ProviderIconAsset provider={provider} className={modelIconClass} color={monochrome ? 'currentColor' : undefined} />;
}
