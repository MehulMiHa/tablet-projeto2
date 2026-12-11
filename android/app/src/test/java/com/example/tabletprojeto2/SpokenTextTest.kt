package com.example.tabletprojeto2

import org.junit.Assert.*
import org.junit.Test

class SpokenTextTest {
    @Test fun listsAndInlineCodeDoNotReadTheirFormattingButKeepPortugueseAccents() {
        val result = assistantSpokenText("## Opções\n* **Põe** a luz à entrada.\n* Abre `exemplo` e ´ficheiro´.\n* _Está_ tudo bem.")
        assertEquals("Opções. Põe a luz à entrada. Abre exemplo e ficheiro. Está tudo bem.", result)
        assertFalse(result.contains('*'))
        assertFalse(result.contains('`'))
    }
    @Test fun linksAreNamedAndLongCodeIsLeftOnScreen() {
        val result = assistantSpokenText("Vê [o calendário](https://www.example.com/agenda).\n```js\nconsole.log('olá');\n```\nJá está.")
        assertTrue(result.contains("Vê o calendário."))
        assertTrue(result.contains("O exemplo está no ecrã."))
        assertFalse(result.contains("console"))
        assertFalse(result.contains("https"))
    }
    @Test fun normalPunctuationNumbersAndWordsArePreserved() {
        assertEquals("São 20h45. Precisas do micro-ondas? 2 vezes 3 dá 6.", assistantSpokenText("São 20h45. Precisas do micro-ondas? 2*3 dá 6."))
        assertEquals("Ação à distância: é possível, não é?", assistantSpokenText("Ação à distância: é possível, não é?"))
    }
}
