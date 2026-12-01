package com.parentalcontrol.child.network

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.net.InetSocketAddress

class ChildStartupAndQrTest {

    private lateinit var server: HttpServer
    private lateinit var client: ChildRestClient
    private val capturedBodies = mutableListOf<String>()
    private var nextCode = 200
    private var nextBody = "{}"

    @Before
    fun setUp() {
        capturedBodies.clear()
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange ->
            val reqBody = exchange.requestBody.bufferedReader().readText()
            capturedBodies.add(reqBody)
            val bytes = nextBody.toByteArray(Charsets.UTF_8)
            exchange.responseHeaders.add("Content-Type", "application/json")
            exchange.sendResponseHeaders(nextCode, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        client = ChildRestClient("http://127.0.0.1:${server.address.port}")
    }

    @After
    fun tearDown() {
        server.stop(0)
    }

    @Test
    fun `classifyStartupDevice maps all authoritative states and never misclassifies outages as new_device`() = runBlocking {
        nextCode = 200
        nextBody = """{"data":{"IsGuardBind":false,"state":"new_device","recoveryRequired":false}}"""
        assertEquals(ChildStartupClassification.NewDevice, client.classifyStartupDevice("sn-1"))

        nextBody = """{"data":{"IsGuardBind":false,"state":"unbound","recoveryRequired":false}}"""
        assertEquals(ChildStartupClassification.UnboundDevice, client.classifyStartupDevice("sn-1"))

        nextBody = """{"data":{"IsGuardBind":false,"state":"pairing_incomplete","recoveryRequired":false}}"""
        assertEquals(ChildStartupClassification.IncompleteEnrollment, client.classifyStartupDevice("sn-1"))

        nextBody = """{"data":{"IsGuardBind":true,"state":"recovery_required","recoveryRequired":true}}"""
        assertEquals(ChildStartupClassification.RecoveryRequired, client.classifyStartupDevice("sn-1"))

        nextBody = """{"data":{"IsGuardBind":false,"state":"revoked","recoveryRequired":false}}"""
        assertEquals(ChildStartupClassification.RevokedOrSuspended, client.classifyStartupDevice("sn-1"))

        nextCode = 503
        nextBody = """{"message":"Service Unavailable"}"""
        assertTrue(client.classifyStartupDevice("sn-1") is ChildStartupClassification.NetworkFailure)

        nextCode = 429
        nextBody = """{"message":"Rate limited"}"""
        assertTrue(client.classifyStartupDevice("sn-1") is ChildStartupClassification.NetworkFailure)

        nextCode = 200
        nextBody = """not-valid-json"""
        assertTrue(client.classifyStartupDevice("sn-1") is ChildStartupClassification.InvalidResponse)
    }

    @Test
    fun `waitForQrClaim and claimQrEnrollment handle ready, waiting, and valid credentials`() = runBlocking {
        nextCode = 200
        nextBody = """{"status":"waiting"}"""
        assertEquals(QrWaitOutcome.Waiting, client.waitForQrClaim("sn-1", "claim-token-1234567890"))

        nextBody = """{"status":"ready","sessionId":"11111111-1111-4111-8111-111111111111"}"""
        val ready = client.waitForQrClaim("sn-1", "claim-token-1234567890")
        assertTrue(ready is QrWaitOutcome.Ready)
        assertEquals("11111111-1111-4111-8111-111111111111", (ready as QrWaitOutcome.Ready).sessionId)

        nextBody = """{"data":{"isBound":true,"token":"jwt-tok","refreshToken":"ref-tok","parentId":"22222222-2222-4222-8222-222222222222","childDeviceId":"33333333-3333-4333-8333-333333333333","sessionId":"11111111-1111-4111-8111-111111111111"}}"""
        val claimed = client.claimQrEnrollment("sn-1", "claim-token-1234567890")
        assertTrue(claimed.success)
        assertEquals("jwt-tok", claimed.deviceToken)
        assertEquals("ref-tok", claimed.refreshToken)
        assertEquals("33333333-3333-4333-8333-333333333333", claimed.deviceId)
    }

    @Test
    fun `recoverDevice forwards requestId for lost-response retry idempotency`() = runBlocking {
        nextCode = 200
        nextBody = """{"success":true,"deviceToken":"tok-1","refreshToken":"ref-1","deviceId":"dev-1","parentId":"par-1","childName":"Kid"}"""
        val reqId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        val res = client.recoverDevice("sn-1", "654321", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", reqId)
        assertTrue(res.success)
        assertEquals("dev-1", res.deviceId)
        val sentJson = JSONObject(capturedBodies.last())
        assertEquals(reqId, sentJson.getString("requestId"))
        assertEquals("654321", sentJson.getString("recoveryCode"))
    }
}
