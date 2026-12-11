package com.example.tabletprojeto2

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EddyRadioPolicyTest {
    @Test fun radioExceptionCannotBeUsedToOpenOtherRemoteResources() {
        assertTrue(isEddyOrbitalStream("https://ec2.yesstreaming.net:3025/stream"))
        for (value in listOf(
            "http://ec2.yesstreaming.net:3025/stream", "https://ec2.yesstreaming.net/stream",
            "https://ec2.yesstreaming.net:443/stream", "https://ec2.yesstreaming.net:3025/stream/",
            "https://ec2.yesstreaming.net:3025/other", "https://ec2.yesstreaming.net:3025/stream?url=https://evil.example",
            "https://ec2.yesstreaming.net:3025/stream#player", "https://ec2.yesstreaming.net:3025/%73tream",
            "https://user@ec2.yesstreaming.net:3025/stream", "https://ec2.yesstreaming.net.evil.example:3025/stream",
            "https://ec2.yesstreaming.net@evil.example:3025/stream", "javascript:alert(1)", "file:///stream", "malformed url"
        )) assertFalse("Unexpected remote exception: $value", isEddyOrbitalStream(value))
    }
}
