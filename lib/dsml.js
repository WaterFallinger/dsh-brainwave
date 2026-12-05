/**
 * dsml.js —— tools 伪装的公共套件。
 *
 * prefix 和 function calling 在 API 层互斥（400），起念/前缀注入那一轮只能二选一。
 * 这套东西把 `tools` 字段按 DeepSeek-V4.1 的官方模板渲染成 system 里的文本，
 * 并在响应端把模型写回正文的 DSML 调用抠出来、转成结构化 tool-call。
 *
 * 三个插件共用：
 *   - dsh-brainwave 本体    （maskTools 开关，默认关）
 *   - dsh-brainwave-test    （开关复用）
 *   - dsh-beta-adapter      （触发轮必用）
 *
 * 模板依据：deepseek-ai/DeepSeek-V4.1-Flash 仓库的 chat_template.jinja 里 render_tools
 * 宏（逐字对照，不要改措辞）：
 *   `## Tools` → 说明句 → `<｜DSML｜ calls>` 示例（**有空格、是 calls**）→
 *   string 参数说明 → thinking 两句 → `### Available Tool Schemas` →
 *   **每行一个紧凑 JSON** → 结尾要求。
 *   ⚠️ 别套 V4 Pro：那个模型用 `<｜DSML｜tool_calls>`（无空格），和 V4.1 不同。
 *
 * 解析端三层：
 *   1. tryOfficialDsml —— 官方精确锚点（encoding.py parse_tool_calls 同款 token）
 *   2. collectLoose     —— 宽容正则（兜底双竖线/无空格/粘连/斜杠变位）
 *   3. collectDsmlCalls —— 先官方后宽容，共享 tail 循环吃残渣
 * 另有 scrubDsmlLeak（显示兜底）和 washHistoryContent（洗历史防自循环）。
 */

/** 调用标记：模型实际输出 ｜｜DSML｜｜（双竖线、不一定带尖括号），只认核心字 */
export const DSML_MARK = /[｜|]{1,3}DSML[｜|]{1,3}/

/**
 * 按官方 render_tools 宏把工具 schema 渲染成 system 文本。
 * @param {Array} tools DSH 的工具定义（{name, description, parameters}）
 * @returns {string}
 */
export function renderToolsSystem(tools) {
  const schemaLines = (tools || []).map((t) => JSON.stringify({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }))
  return [
    '## Tools',
    '',
    'You have access to a set of tools to help answer the user\'s question. You can invoke tools by writing a "<｜DSML｜ calls>" block like the following:',
    '',
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="$TOOL_NAME">',
    '<｜DSML｜ parameter name="$PARAMETER_NAME" string="true|false">$PARAMETER_VALUE</｜DSML｜ parameter>',
    '...',
    '</｜DSML｜ invoke>',
    '<｜DSML｜ invoke name="$TOOL_NAME2">',
    '...',
    '</｜DSML｜ invoke>',
    '</｜DSML｜ calls>',
    '',
    'String parameters should be specified as is and set `string="true"`. For all other types (numbers, booleans, arrays, objects), pass the value in JSON format and set `string="false"`.',
    '',
    'If thinking_mode is enabled (triggered by <think>), you MUST output your complete reasoning inside <think>...</think> BEFORE any tool calls or final response.',
    '',
    'Otherwise, output directly after </think> with tool calls or final response.',
    '',
    '### Available Tool Schemas',
    '',
    ...schemaLines,
    '',
    'You MUST strictly follow the above defined tool name and parameter schemas to invoke tool calls.',
  ].join('\n')
}

/**
 * 把渲染好的工具块追加到最后一条 system 消息末尾；没有 system 就新建一条。
 * @param {Array} messages 会被就地修改
 * @param {string} schemaText renderToolsSystem 的输出
 * @returns {Array} 同一个 messages
 */
export function appendToolsToSystem(messages, schemaText) {
  let last = -1
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i] && messages[i].role === 'system') last = i
  }
  if (last >= 0) {
    messages[last].content = [String(messages[last].content || ''), schemaText].filter(Boolean).join('\n\n')
  } else {
    messages.unshift({ role: 'system', content: schemaText })
  }
  return messages
}

/**
 * 第一段：官方精确锚点。锚点是 encoding.py parse_tool_calls 的同款 token：
 *   `<｜DSML｜ invoke` / `</｜DSML｜ invoke` / `<｜DSML｜ parameter` / `/｜DSML｜ parameter`
 * 参数值以"后面紧跟 <"结尾（官方正则 `(.*?)<$` 的等价物）。
 * 官方对格式错误直接 raise；这里改成返回 null，交给下面的宽容解析兜底。
 * @param {string} text 从第一个 DSML 标记开始的文本
 * @returns {{calls: {name: string, arguments: string}[], end: number}|null}
 */
export function tryOfficialDsml(text) {
  const s = String(text || '')
  const M = '｜DSML｜'
  const TC_START = '<' + M + ' invoke'
  const TC_END = '</' + M + ' invoke>'
  const P_START = '<' + M + ' parameter'
  const P_END = '/' + M + ' parameter'
  const BLOCK_END = '</' + M + ' calls>'

  const calls = []
  let index = 0

  while (index < s.length) {
    let minPos = -1
    let stop = ''
    for (const tok of [TC_START, BLOCK_END]) {
      const pos = s.indexOf(tok, index)
      if (pos !== -1 && (minPos === -1 || pos < minPos)) { minPos = pos; stop = tok }
    }
    if (minPos === -1) break
    if (stop === BLOCK_END) break
    index = minPos + TC_START.length

    // 工具名：官方期望 ` name="...">\n`
    const nameMatch = /^ name="([^"]*)">\n/.exec(s.slice(index))
    if (!nameMatch) return null
    const toolName = nameMatch[1]
    index += nameMatch[0].length

    // 参数们：官方循环——parameter 锚点 + name/string，值读到 /｜DSML｜ parameter
    const args = {}
    let pIdx = s.indexOf(P_START, index)
    let eIdx = s.indexOf(TC_END, index)
    while (pIdx !== -1 && (eIdx === -1 || pIdx < eIdx)) {
      const nameAt = pIdx + P_START.length
      const pMatch = /^ name="([^"]*)" string="(true|false)">/.exec(s.slice(nameAt))
      if (!pMatch) return null
      const key = pMatch[1]
      const isStr = pMatch[2]
      const vStart = nameAt + pMatch[0].length
      const pe = s.indexOf(P_END, vStart)
      if (pe === -1) return null
      const raw = s.slice(vStart, pe)
      const val = raw.endsWith('<') ? raw.slice(0, -1) : raw
      if (isStr === 'true') args[key] = val
      else {
        try { args[key] = JSON.parse(val) } catch { args[key] = val }
      }
      index = pe + P_END.length
      pIdx = s.indexOf(P_START, index)
      eIdx = s.indexOf(TC_END, index)
    }
    if (eIdx === -1) return null
    index = eIdx + TC_END.length
    calls.push({ name: toolName, arguments: JSON.stringify(args) })
  }

  if (!calls.length) return null
  return { calls, end: index }
}

/**
 * 第二段：宽容正则。模型漂移（双竖线/无空格/粘连/斜杠前后位置变化）都在这兜。
 */
export function collectLoose(text) {
  const invokeRe = /[｜|]{1,3}DSML[｜|]{1,3}\s*invoke\s+name="([^"]*)"[^>]*>([\s\S]*?)<\/?[｜|]{1,3}DSML[｜|]{1,3}\s*\/?\s*invoke>/g
  const paramRe = /[｜|]{1,3}DSML[｜|]{1,3}\s*parameter\s+name="([^"]*)"\s+string="(true|false)"[^>]*>([\s\S]*?)<\/?[｜|]{1,3}DSML[｜|]{1,3}\s*\/?\s*parameter>/g
  const calls = []
  let end = 0
  let m
  while ((m = invokeRe.exec(text))) {
    const name = m[1]
    const body = m[2]
    const args = {}
    let p
    while ((p = paramRe.exec(body))) {
      const key = p[1]
      const raw = p[3]
      if (p[2] === 'true') args[key] = raw
      else {
        try { args[key] = JSON.parse(raw) } catch { args[key] = raw }
      }
    }
    calls.push({ name, arguments: JSON.stringify(args) })
    end = invokeRe.lastIndex
  }
  if (!end) return null
  return { calls, end }
}

/**
 * 第三段：闭合零要求。
 *
 * 实测规律：模型崩的时候，**开标签几乎总是对的**（invoke 的 name、parameter 的
 * name/string 都齐全），坏的全在闭合——缺词（`</｜DSML｜>`）、错名（`</tool_calls>`）、
 * 多重闭合、干脆没有闭合。所以顺着模型的脾气：调用由开标签确定，闭合可有可无，
 * 参数值和调用块靠"下一个标记"断界。
 * @param {string} text 从第一个 DSML 标记开始的文本
 * @returns {{calls: {name: string, arguments: string}[], end: number}|null}
 */
export function collectNoClose(text) {
  const s = String(text || '')
  const INVOKE_OPEN = /<?[｜|]{1,3}DSML[｜|]{1,3}\s*invoke\s+name="([^"]*)"\s*>/g
  const PARAM_OPEN = /<?[｜|]{1,3}DSML[｜|]{1,3}\s*parameter\s+name="([^"]*)"\s+string="(true|false)"\s*>/g
  const ANY_MARK = /[｜|]{1,3}DSML[｜|]{1,3}/g

  const calls = []
  let end = 0
  let searchFrom = 0
  for (;;) {
    INVOKE_OPEN.lastIndex = searchFrom
    const im = INVOKE_OPEN.exec(s)
    if (!im) break
    const name = im[1]
    const args = {}
    let cursor = im.index + im[0].length

    // 扫参数：参数开标签必须出现在下一个 invoke 开标签之前
    for (;;) {
      PARAM_OPEN.lastIndex = cursor
      const pm = PARAM_OPEN.exec(s)
      INVOKE_OPEN.lastIndex = cursor
      const nextInv = INVOKE_OPEN.exec(s)
      if (!pm || (nextInv && nextInv.index < pm.index)) {
        // 没有更多参数：这个 invoke 到此为止
        cursor = nextInv ? nextInv.index : s.length
        break
      }
      const key = pm[1]
      const isStr = pm[2]
      const vstart = pm.index + pm[0].length
      // 值结束 = 下一个任意 DSML 标记；没有就取文本尾
      ANY_MARK.lastIndex = vstart
      const am = ANY_MARK.exec(s)
      const vend = am ? am.index : s.length
      let raw = s.slice(vstart, vend)
      // 剥掉尾部粘连的 < / 空白（残缺闭合的开头）
      raw = raw.replace(/[<\s/]+$/, '')
      if (isStr === 'true') args[key] = raw
      else {
        try { args[key] = JSON.parse(raw) } catch { args[key] = raw }
      }
      cursor = vend
    }
    calls.push({ name, arguments: JSON.stringify(args) })
    end = cursor
    searchFrom = cursor
  }
  if (!calls.length) return null
  return { calls, end }
}

/**
 * 入口：官方精确锚点 → 宽容正则；然后共享 tail 循环吃残渣。
 * ⚠️ 不接 collectNoClose：它不要求闭合，流式中会把半截调用提前执行。
 * collectNoClose 只在流结束（模型不会再写）时由调用方做最后抢救。
 * @returns {{calls: {name: string, arguments: string}[], end: number}|null}
 *          还没闭合时返回 null（调用方等下一片）
 */
export function collectDsmlCalls(text) {
  const s = String(text || '')
  const base = tryOfficialDsml(s) || collectLoose(s)
  if (!base) return null
  const calls = base.calls
  let end = base.end
  // 收尾：从调用块结尾往后一层层吃掉所有 DSML 相关残渣，直到碰到正常文字。三种真实形态：
  //   `<｜</｜｜DSML｜｜/tool_calls>`  粘连的闭合
  //   `</｜｜DSML｜｜ invoke>`         正常闭合
  //   `</invoke>`                     裸闭合（模型多打的，真实样本里出现过）
  // 吃不干净就会留在正文里，只能靠 scrub 掩盖——掩盖不是修复。
  for (;;) {
    const rest = s.slice(end)
    const glued = /^\s*(?:[<｜|/]|DSML|\s){0,20}?(?:calls|tool_calls)\s*>/.exec(rest)
    const bare = /^\s*<\/?(?:invoke|parameter)\s*>/.exec(rest)
    const m = glued || bare
    if (!m) break
    end += m[0].length
  }
  return { calls, end }
}

/**
 * 抹掉泄漏到正文里的 DSML 残片。三种真实形态：
 *   1. 带完整 DSML 标记的粘连闭合（`<|</｜｜DSML｜｜/tool_calls>`）
 *   2. 纯符号碎片（`\n\n<｜\n</｜`，不带 DSML 字样）
 *   3. 裸闭合残渣（`<\n</invoke>`，只有标签名）
 * @param {string} text
 * @returns {string}
 */
export function scrubDsmlLeak(text) {
  if (!text) return text
  const s = String(text)

  // 1) 含完整 DSML 标记：短片段整段丢，长文本只剥标签
  if (/[｜|]{1,3}DSML[｜|]{1,3}/.test(s)) {
    if (s.length < 100) return ''
    return s.replace(/[<｜|]{0,3}<\/?[｜|]{1,3}DSML[｜|]{1,3}[^>]{0,60}>?/g, '')
  }

  // 2) 纯符号碎片：只有尖括号/竖线/斜杠，不含任何汉字、字母、数字
  const t = s.trim()
  if (t.length > 0 && t.length < 40 && /^[<｜|/\s]+$/.test(t) && /[<｜|]/.test(t)) return ''

  // 3) 裸闭合残渣：只有标签名（invoke/parameter/calls/tool_calls），没有正常内容
  if (t.length > 0 && t.length < 60 && /^[\s<｜|/]*(?:<\/?(?:invoke|parameter|calls|tool_calls)\s*>?[\s<｜|/]*)+$/i.test(t)) return ''

  return s
}

/**
 * 洗历史：以前漏的残片（"<｜"、"</｜" 这类）被当成正文写进了历史，
 * 模型会照着自己历史里的样子继续漏——发出去之前统一洗一遍。
 * @param {Array} messages OpenAI 消息数组（不会被修改）
 * @returns {Array} 洗过的新数组
 */
export function washHistoryContent(messages) {
  return (messages || []).map((m) => (
    typeof m.content === 'string' ? { ...m, content: scrubDsmlLeak(m.content) } : m
  ))
}

/**
 * 把一个 tool-call 渲染成 DSML 调用文本（官方格式，模型能照抄的形态）。
 * @param {{name?: string, function?: {name?: string, arguments?: string}, arguments?: string}} call
 * @returns {string}
 */
export function renderDsmlCall(call) {
  const name = call?.name ?? call?.function?.name ?? ''
  let args = call?.arguments ?? call?.function?.arguments ?? '{}'
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = null }
  }
  const lines = ['<｜DSML｜ invoke name="' + name + '">']
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    for (const [k, v] of Object.entries(args)) {
      const isStr = typeof v === 'string'
      lines.push('<｜DSML｜ parameter name="' + k + '" string="' + isStr + '">'
        + (isStr ? v : JSON.stringify(v)) + '</｜DSML｜ parameter>')
    }
  }
  lines.push('</｜DSML｜ invoke>')
  return lines.join('\n')
}

/**
 * 伪装模式的历史转换：**不剥**工具往返，把它渲染成文本留在历史里。
 *   - assistant 的 tool_calls → DSML 调用文本：模型看得到自己调过什么，
 *     成功调用成了格式示例，下一轮有样可抄
 *   - role: tool 的结果 → user 消息里的 <tool_result> 块（V4.1 官方模板的做法）
 * 历史里因此没有任何结构化 tool 字段，不会触发 400。
 * 用法：先 washHistoryContent（洗掉文本里漏的残片），再 maskToolHistory。
 * @param {Array} wire OpenAI 消息数组（不会被修改）
 * @returns {Array} 转换后的新数组
 */
export function maskToolHistory(wire) {
  const out = []
  for (const m of wire || []) {
    if (m.role === 'tool') {
      out.push({ role: 'user', content: '<tool_result>' + String(m.content ?? '') + '</tool_result>' })
      continue
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const callsText = m.tool_calls.map(renderDsmlCall).join('\n')
      const block = '\n\n<｜DSML｜ calls>\n' + callsText + '\n</｜DSML｜ calls>\n'
      const next = { role: 'assistant', content: String(m.content || '') + block }
      if (m.reasoning_content) next.reasoning_content = m.reasoning_content
      out.push(next)
      continue
    }
    out.push(m)
  }
  return out
}
