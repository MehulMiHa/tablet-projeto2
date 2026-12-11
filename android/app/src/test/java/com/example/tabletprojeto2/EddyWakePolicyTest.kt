package com.example.tabletprojeto2

import org.junit.Assert.*
import org.junit.Test

class EddyWakePolicyTest {
    private fun words(phrase: String, confidence: Double = 0.95) = phrase.split(" ").mapIndexed { index, word ->
        WakeWordEvidence(word, confidence, index * .35, index * .35 + .3)
    }

    @Test fun onlyTheThreeCompletedCompoundCallsAreAccepted() {
        for (phrase in listOf("eddy teddy", "hey eddy", "ola eddy")) {
            assertTrue(phrase, EddyWakePolicy.accepts(phrase, words(phrase), true))
            assertFalse("A partial must not open the microphone: $phrase", EddyWakePolicy.accepts(phrase, words(phrase), false))
        }
        assertTrue(EddyWakePolicy.accepts("eddy teddy", words("eddy teddy", .815904), true))
    }

    @Test fun bareNamesFragmentsAndBackgroundSentencesNeverWake() {
        for (phrase in listOf("eddy", "eddie", "teddy", "hey", "ola", "[unk]", "ola [unk]", "hey eddy [unk]", "falamos com eddy", "o teddy esta no quarto")) {
            assertFalse(phrase, EddyWakePolicy.accepts(phrase, words(phrase), true))
        }
        assertFalse(EddyWakePolicy.grammar.contains("eddy"))
        assertFalse(EddyWakePolicy.grammar.contains("eddie"))
        assertTrue(EddyWakePolicy.grammar.contains("[unk]"))
    }

    @Test fun confidentTextWithoutMatchingWordEvidenceIsRejected() {
        assertFalse(EddyWakePolicy.accepts("hey eddy", emptyList(), true))
        assertFalse(EddyWakePolicy.accepts("hey eddy", words("ola eddy"), true))
        assertFalse(EddyWakePolicy.accepts("hey eddy", words("hey eddy", .74), true))
        assertFalse(EddyWakePolicy.accepts("hey eddy", listOf(words("hey eddy")[0].copy(confidence = .76), words("hey eddy")[1].copy(confidence = .81)), true))
        assertFalse(EddyWakePolicy.accepts("hey eddy", words("hey eddy", Double.NaN), true))
    }

    @Test fun wordsFromSeparateUtterancesCannotBeCombinedIntoACall() {
        val ordinary = words("hey eddy")
        assertFalse(EddyWakePolicy.accepts("hey eddy", listOf(ordinary[0], ordinary[1].copy(start = 2.0, end = 2.4)), true))
        assertFalse(EddyWakePolicy.accepts("hey eddy", listOf(ordinary[0], ordinary[1].copy(start = .1, end = .6)), true))
        assertFalse(EddyWakePolicy.accepts("hey eddy", listOf(ordinary[0].copy(end = .01), ordinary[1]), true))
    }
}
