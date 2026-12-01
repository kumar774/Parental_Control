package com.parentalcontrol.parent.pairing

import com.parentalcontrol.parent.ui.pairing.ChildQrValidationResult
import com.parentalcontrol.parent.ui.pairing.parseChildQrContract
import org.junit.Assert.*
import org.junit.Test

class DevicePairingRecoveryContractTest {

    @Test
    fun `parseChildQrContract extracts optional claimToken while preserving legacy hardware URL compatibility`() {
        val withClaim = "https://parentalcontrol.app/#/parentactivate?type=licence&brand=Vivo&model=V2220&sn=AnID1234567890abcdef&mac=&claim=secretclaimtoken123456"
        val parsedWithClaim = parseChildQrContract(withClaim)
        assertTrue(parsedWithClaim is ChildQrValidationResult.HardwareBinding)
        val hb = parsedWithClaim as ChildQrValidationResult.HardwareBinding
        assertEquals("AnID1234567890abcdef", hb.sn)
        assertEquals("Vivo", hb.brand)
        assertEquals("V2220", hb.model)
        assertEquals("secretclaimtoken123456", hb.claimToken)

        val withoutClaim = "https://parentalcontrol.app/#/parentactivate?type=licence&brand=Samsung&model=A14&sn=AnIDabcdef1234567890&mac="
        val parsedWithoutClaim = parseChildQrContract(withoutClaim)
        assertTrue(parsedWithoutClaim is ChildQrValidationResult.HardwareBinding)
        val hbLegacy = parsedWithoutClaim as ChildQrValidationResult.HardwareBinding
        assertEquals("AnIDabcdef1234567890", hbLegacy.sn)
        assertNull(hbLegacy.claimToken)
    }
}
