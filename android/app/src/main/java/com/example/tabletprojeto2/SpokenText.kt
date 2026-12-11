package com.example.tabletprojeto2

/** Formatting stays on screen; the voice receives natural language. */
internal fun assistantSpokenText(source: String): String {
    var text = source.replace("\r\n", "\n").replace('\r', '\n')
    text = text.replace(Regex("(?s)```[^\n]*\n.*?```|~~~[^\n]*\n.*?~~~"), " O exemplo está no ecrã. ")
    text = text.replace(Regex("!?\\[([^]\\n]*)]\\(https?://[^\\s)]+\\)"), "$1")
    text = text.replace(Regex("<?https?://[^\\s>]+>?"), "")
    text = text.replace(Regex("</?[A-Za-z][^>]*>"), "")
    text = text.replace("&amp;", "e").replace("&quot;", "\"").replace("&#39;", "'").replace("&lt;", "<").replace("&gt;", ">")
    text = text.replace(Regex("\\\\([`*_{}\\[\\]()#+.!>~\\-])"), "$1")
    text = text.replace(Regex("(?m)^\\s{0,3}#{1,6}\\s+"), "")
    text = text.replace(Regex("(?m)^[ \\t]*(?:[-*+•]\\s+|>\\s*)+"), "")
    text = text.replace(Regex("(?<=\\d)\\s*\\*\\s*(?=\\d)"), " vezes ")
    text = text.replace(Regex("[`´*]"), "").replace("__", "").replace("~~", "")
    text = text.replace(Regex("_([^_\\n]+)_"), "$1")
    text = text.replace(Regex("(?m)^[ \\t]*[-_=]{3,}[ \\t]*$"), "")
    text = text.replace(Regex("[ \\t]+"), " ").trim()
    text = text.replace(Regex("([.!?…]) *\\n+"), "$1 ").replace(Regex(" *\\n+ *"), ". ")
    return text.replace(Regex(" {2,}"), " ").trim()
}
