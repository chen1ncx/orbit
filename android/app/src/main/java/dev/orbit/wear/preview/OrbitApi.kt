package dev.orbit.wear.preview

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URI
import java.net.URL
import java.time.Instant

/** Owner credentials stay in internal storage; never put these values in logs or saved UI state. */
data class OrbitConnection(val server: String, val token: String) {
    val cleartext: Boolean get() = server.startsWith("http:")

    companion object {
        fun validated(server: String, token: String): OrbitConnection {
            val address = server.trim().trimEnd('/')
            val uri = try { URI(address) } catch (_: Exception) { throw IllegalArgumentException("服务地址无效") }
            require(uri.scheme in listOf("http", "https") && !uri.host.isNullOrBlank() &&
                uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null &&
                uri.path.orEmpty().isEmpty()) { "请输入 http(s)://主机:端口，不含路径或凭据" }
            require(token.isNotBlank() && token.none { it.isISOControl() }) { "请输入有效 Owner token" }
            return OrbitConnection(address, token.trim())
        }

        suspend fun load(context: Context): OrbitConnection? = withContext(Dispatchers.IO) {
            val file = File(context.filesDir, "connection.json")
            if (!file.exists()) return@withContext null
            val json = JSONObject(file.readText())
            validated(json.getString("server"), json.getString("token"))
        }

        suspend fun save(context: Context, connection: OrbitConnection) = withContext(Dispatchers.IO) {
            context.openFileOutput("connection.json", Context.MODE_PRIVATE).use {
                it.write(JSONObject().put("server", connection.server).put("token", connection.token)
                    .toString().toByteArray(Charsets.UTF_8))
            }
            // MODE_PRIVATE creates new files as 0600; also tighten a pre-existing ADB-created file.
            val file = File(context.filesDir, "connection.json")
            file.setReadable(false, false)
            file.setWritable(false, false)
            file.setReadable(true, true)
            file.setWritable(true, true)
        }
    }
}

data class OrbitAgent(val id: String, val name: String, val adapter: String, val approved: Boolean, val online: Boolean)
data class OrbitInvite(val value: String, val expiresAt: Long)
data class OrbitTask(val id: String, val status: String, val text: String, val error: String, val eventCount: Int) {
    val finished: Boolean get() = status.lowercase() in setOf("completed", "complete", "done", "succeeded", "success", "failed", "error", "cancelled", "canceled", "rejected", "expired", "interrupted")
}

class OrbitApi(private val connection: OrbitConnection) {
    suspend fun agents(): List<OrbitAgent> {
        val list = request("GET", "/v1/agents").getJSONArray("agents")
        return (0 until list.length()).map { index ->
            val item = list.getJSONObject(index)
            OrbitAgent(item.getString("id"), item.optString("name", "Agent"), item.optString("adapter"),
                item.optBoolean("approved"), item.optBoolean("online"))
        }
    }

    suspend fun invite(): OrbitInvite {
        val result = request("POST", "/v1/invites", JSONObject())
        val raw = result.get("expiresAt").toString()
        val numeric = raw.toLongOrNull()
        val expires = if (numeric != null) {
            if (numeric < 10_000_000_000L) numeric * 1000 else numeric
        } else Instant.parse(raw).toEpochMilli()
        return OrbitInvite(result.getString("invite"), expires)
    }

    suspend fun approve(id: String) { request("POST", "/v1/agents/${Uri.encode(id)}/approve", JSONObject()) }
    suspend fun revoke(id: String) { request("POST", "/v1/agents/${Uri.encode(id)}/revoke", JSONObject()) }
    suspend fun createTask(agentId: String, prompt: String): OrbitTask = parseTask(
        request("POST", "/v1/tasks", JSONObject().put("agentId", agentId).put("prompt", prompt)))
    suspend fun task(id: String): OrbitTask = parseTask(request("GET", "/v1/tasks/${Uri.encode(id)}"))
    suspend fun cancel(id: String) { request("POST", "/v1/tasks/${Uri.encode(id)}/cancel", JSONObject()) }

    private fun parseTask(json: JSONObject) = OrbitTask(json.getString("id"), json.optString("status", "unknown"),
        json.optString("text").takeUnless { it == "null" }.orEmpty().replace(connection.token, "[已隐藏]"),
        json.optString("error").takeUnless { it == "null" }.orEmpty().replace(connection.token, "[已隐藏]"),
        json.optJSONArray("events")?.length() ?: 0)

    private suspend fun request(method: String, path: String, body: JSONObject? = null): JSONObject = withContext(Dispatchers.IO) {
        val url = URL(connection.server + path)
        if (connection.cleartext) {
            // Cleartext is only for explicitly configured local testing. Never send a bearer to a public HTTP host.
            val addresses = InetAddress.getAllByName(url.host)
            require(addresses.isNotEmpty() && addresses.all { address ->
                address.isSiteLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
                    (address.address.size == 16 && (address.address[0].toInt() and 0xfe) == 0xfc)
            }) { "HTTP 仅允许私有局域网；公网连接请使用 HTTPS" }
        }
        val http = url.openConnection() as HttpURLConnection
        try {
            http.requestMethod = method
            http.connectTimeout = 10_000
            http.readTimeout = 10_000
            http.instanceFollowRedirects = false
            http.setRequestProperty("Authorization", "Bearer ${connection.token}")
            http.setRequestProperty("Accept", "application/json")
            if (body != null) {
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                http.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = http.responseCode
            if (code !in 200..299) {
                // Do not surface arbitrary error bodies, URLs or credential-bearing exceptions.
                throw OrbitApiException(when (code) {
                    401, 403 -> "认证失败 ($code)，请检查 Owner token"
                    404 -> "资源不存在 (404)"
                    409 -> "状态冲突 (409)，请刷新后重试"
                    429 -> "请求过于频繁 (429)"
                    else -> "服务返回 HTTP $code"
                })
            }
            val bytes = http.inputStream.use { input ->
                val output = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    require(output.size() + count <= 1_048_576) { "服务响应过大" }
                    output.write(buffer, 0, count)
                }
                output.toByteArray()
            }
            if (bytes.isEmpty()) JSONObject() else JSONObject(String(bytes, Charsets.UTF_8))
        } finally { http.disconnect() }
    }
}

class OrbitApiException(message: String) : Exception(message)

fun orbitError(error: Exception): String = when (error) {
    is OrbitApiException -> error.message ?: "服务请求失败"
    is java.net.SocketTimeoutException -> "连接超时，请检查手机与服务"
    is java.io.IOException -> "无法连接服务，请检查地址、网络及服务状态"
    is org.json.JSONException -> "服务响应格式不符合 Orbit API"
    is IllegalArgumentException -> error.message ?: "配置或服务数据无效"
    else -> "操作失败，请刷新或检查连接配置"
}
