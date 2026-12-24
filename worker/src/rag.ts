import {
  citationStream,
  DEFAULT_NEMOTRON_MAX_COMPLETION_TOKENS,
  openAiChatCompletionsEventStreamToText,
  resolveAudreyAiGateway,
  resolveWorkersAiChatModel,
  streamViaGatewayChatCompletions,
  streamViaWorkersAiChat,
  type AudreyGatewayEnv,
} from '@au/cf-ai-gateway'
import { stubBookAnswer, textStream } from './stubAnswer'
import {
  retrieveBookChunks,
  type BookChunk,
  type VectorizeBinding,
} from './vectorize'

type AiBinding = {
  run: (model: string, input: Record<string, unknown>) => Promise<unknown>
}

const LANG_INSTRUCTION: Record<string, string> = {
  en: 'Answer in English, in short paragraphs without bullet points or headings. Cite the excerpts as [1], [2] right after what they support. Do not write URLs or a list of sources: the page adds them.',
  zh: '請用繁體中文作答，寫成簡短的段落，不要條列，也不要標題。在有依據的句子後面以 [1]、[2] 標註引註。不要寫網址，也不要列出來源清單，頁面會自動附上。',
  ja: '日本語で、箇条書きや見出しを使わず、短い段落で回答してください。根拠のある文の直後に [1]、[2] の形で出典を示してください。URL や出典一覧は書かないでください（ページが自動で付けます）。',
  de: 'Antworten Sie auf Deutsch in kurzen Absätzen, ohne Aufzählungen und Überschriften. Zitieren Sie die Auszüge als [1], [2] direkt nach dem, was sie belegen. Schreiben Sie keine URLs und keine Quellenliste: Die Seite ergänzt sie.',
  th: 'ตอบเป็นภาษาไทยเป็นย่อหน้าสั้น ๆ ไม่ใช้รายการหัวข้อย่อยหรือหัวเรื่อง อ้างอิงข้อความที่ให้มาด้วย [1], [2] ต่อท้ายประโยคที่อ้างถึง ไม่ต้องเขียน URL หรือรายการแหล่งที่มา หน้าเว็บจะเพิ่มให้เอง',
  el: 'Απαντήστε στα ελληνικά με σύντομες παραγράφους, χωρίς κουκκίδες και επικεφαλίδες. Παραπέμπετε στα αποσπάσματα ως [1], [2] αμέσως μετά από αυτό που στηρίζουν. Μη γράφετε URL ούτε κατάλογο πηγών: τα προσθέτει η σελίδα.',
}


function chunkFootnoteLabel(c: BookChunk): string {
  return c.metadata.heading || c.metadata.chapterTitle || 'Section'
}

function footnoteDefsFromChunks(chunks: BookChunk[]): string {
  return chunks
    .map((c, i) => `[^${i + 1}]: [${chunkFootnoteLabel(c)}](${c.metadata.url})`)
    .join('\n')
}

function buildMessages(
  question: string,
  chunks: BookChunk[],
  lang: string,
): Array<{ role: string; content: string }> {
  const cite = chunks
    .map((c, i) => {
      const label = c.metadata.heading || c.metadata.chapterTitle || 'Section'
      return `[${i + 1}] ${label}\n${c.metadata.content}`
    })
    .join('\n\n')
  const instruction =
    LANG_INSTRUCTION[lang] ?? LANG_INSTRUCTION.en
  return [
    {
      role: 'system',
      content:
        'You are a helpful assistant for the Plurality book. Answer only from the excerpts. Be concise. If excerpts are insufficient, say so briefly.',
    },
    {
      role: 'user',
      content: `${instruction}\n\nQuestion: ${question}\n\nExcerpts:\n${cite}`,
    },
  ]
}

function retrievalStubMarkdown(
  question: string,
  lang: string,
  chunks: BookChunk[],
): string {
  const lines = [
    `*(No AI gateway configured; showing retrieved excerpts — lang=${lang})*`,
    '',
    `**${question.trim()}**`,
    '',
  ]
  chunks.forEach((c, i) => {
    const label = chunkFootnoteLabel(c)
    lines.push(`[^${i + 1}] **${label}**`)
    lines.push('')
    lines.push(c.metadata.content.slice(0, 400) + (c.metadata.content.length > 400 ? '…' : ''))
    lines.push('')
  })
  if (chunks.length > 0) {
    lines.push('')
    lines.push(footnoteDefsFromChunks(chunks))
  }
  return lines.join('\n')
}

export async function streamBookAnswer(
  env: AudreyGatewayEnv & {
    AI?: AiBinding
    BOOK_VECTORIZE?: VectorizeBinding
  } | undefined,
  question: string,
  lang: string,
): Promise<Response> {
  const bindings = env ?? {}
  const ai = bindings.AI
  const vectorize = bindings.BOOK_VECTORIZE
  let chunks: BookChunk[] = []
  if (ai && vectorize) {
    chunks = await retrieveBookChunks(ai, vectorize, question, lang)
  }
  const gateway = resolveAudreyAiGateway(bindings)
  const gatewayConfig =
    gateway && gateway.kind === 'chat' ? gateway.config : undefined
  const workersAiModel = resolveWorkersAiChatModel(bindings.AUDREY_MODEL, lang)
  if (!gatewayConfig && !(workersAiModel && ai)) {
    const body =
      chunks.length > 0
        ? retrievalStubMarkdown(question, lang, chunks)
        : stubBookAnswer(question, lang)
    return new Response(textStream(body), {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    })
  }

  if (chunks.length === 0) {
    const body = stubBookAnswer(question, lang)
    return new Response(textStream(body), {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    })
  }

  if (!ai) {
    const body = retrievalStubMarkdown(question, lang, chunks)
    return new Response(textStream(body), {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    })
  }

  const messages = buildMessages(question, chunks, lang)
  const footnotes = chunks.map((c) => {
    const label = c.metadata.heading || c.metadata.chapterTitle || 'Section'
    return `[${label}](${c.metadata.url})`
  })

  try {
    const byteStream = gatewayConfig
      ? await streamViaGatewayChatCompletions(
          gatewayConfig,
          messages,
          DEFAULT_NEMOTRON_MAX_COMPLETION_TOKENS,
        )
      : await streamViaWorkersAiChat(
          ai,
          workersAiModel!,
          messages,
          DEFAULT_NEMOTRON_MAX_COMPLETION_TOKENS,
        )
    const textStreamOut = byteStream
      .pipeThrough(openAiChatCompletionsEventStreamToText())
      .pipeThrough(citationStream(footnotes))
      .pipeThrough(new TextEncoderStream())

    return new Response(textStreamOut, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      },
    })
  } catch (e) {
    console.error('book answer generation failed', e)
    const body =
      chunks.length > 0
        ? retrievalStubMarkdown(question, lang, chunks)
        : stubBookAnswer(question, lang)
    return new Response(textStream(body), {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    })
  }
}