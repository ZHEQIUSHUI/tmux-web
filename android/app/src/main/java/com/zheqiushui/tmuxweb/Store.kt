package com.zheqiushui.tmuxweb

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** One server: where to SSH to, and which port of it serves tmux-web. */
data class Profile(
  val id: String = UUID.randomUUID().toString(),
  val name: String = "",
  /** "direct": open [directUrl] as it is; "easytier": bundled EasyTier + a local forward; "ssh" */
  val mode: String = "direct",
  val directUrl: String = "",
  /** the EasyTier network name and its shared secret */
  val easyTierNetwork: String = "",
  val easyTierSecret: String = "",
  /** one or more public relay nodes, comma or newline separated */
  val easyTierPeers: String = "",
  /** the tmux-web server's IPv4 address inside the EasyTier network */
  val easyTierServerIP: String = "",
  /** user@host */
  val target: String = "",
  val sshPort: Int = 22,
  val remoteHost: String = "127.0.0.1",
  val remotePort: Int = 8080,
  /** fixed, so the page keeps its settings (they belong to http://<its loopback address>:<port>, see [Logins]) */
  val localPort: Int = 18080,
  /** the private key it logs in with, one of the key list's ([SshKey]); empty = none */
  val keyId: String = "",
  /** that key's text, filled in only for connecting ([ProfileStore.resolved]); never saved
   * here (older versions did: moved to the key list when read) */
  val privateKey: String = "",
  val keyPassphrase: String = "",
  /** empty = asked for when the server wants it */
  val password: String = "",
  /** when it was last connected to (ms), 0 = never: the home screen lists the recent ones first */
  val lastUsed: Long = 0,
) {
  val isDirect get() = mode == "direct"
  val isEasyTier get() = mode == "easytier"
  val title get() = name.ifBlank {
    when {
      isDirect -> directBase?.let { android.net.Uri.parse(it).host } ?: directUrl
      isEasyTier -> easyTierServerIP.ifBlank { easyTierNetwork.ifBlank { "EasyTier" } }
      else -> target
    }
  }
  val user get() = target.substringBefore('@', "")
  val host get() = target.substringAfter('@')
  /** what the card shows under the name */
  val address get() = when {
    isDirect -> directBase ?: directUrl
    isEasyTier -> "EasyTier${easyTierNetwork.trim().let { if (it.isEmpty()) "" else " · $it" }} → ${easyTierServerIP.trim()}:$remotePort"
    else -> "${target.trim()}${if (sshPort == 22) "" else ":$sshPort"} → $remotePort"
  }
  val isComplete get() = when {
    isDirect -> directBase != null
    isEasyTier -> EasyTierConfig.problem(this) == null
    else -> target.contains('@') && host.isNotBlank() && user.isNotBlank() && remotePort > 0 && localPort > 0
  }

  /** The direct address as http(s)://host[:port] ("10.0.0.2:8080" gets http://), or null. */
  val directBase: String?
    get() {
      var s = directUrl.trim().trimEnd('/')
      if (s.isEmpty()) return null
      if (!s.contains("://")) s = "http://$s"
      val u = android.net.Uri.parse(s)
      return if ((u.scheme == "http" || u.scheme == "https") && !u.host.isNullOrBlank()) s else null
    }

  fun toJson() = JSONObject().apply {
    put("id", id); put("name", name); put("mode", mode); put("directUrl", directUrl); put("target", target); put("sshPort", sshPort)
    put("easyTierNetwork", easyTierNetwork); put("easyTierSecret", easyTierSecret); put("easyTierPeers", easyTierPeers); put("easyTierServerIP", easyTierServerIP)
    put("remoteHost", remoteHost); put("remotePort", remotePort); put("localPort", localPort)
    put("keyId", keyId); put("password", password); put("lastUsed", lastUsed)
  }

  companion object {
    fun fromJson(o: JSONObject) = Profile(
      id = o.optString("id", UUID.randomUUID().toString()), name = o.optString("name"), mode = o.optString("mode", "ssh"), directUrl = o.optString("directUrl"), target = o.optString("target"),
      easyTierNetwork = o.optString("easyTierNetwork"), easyTierSecret = o.optString("easyTierSecret"),
      easyTierPeers = o.optString("easyTierPeers"), easyTierServerIP = o.optString("easyTierServerIP"),
      sshPort = o.optInt("sshPort", 22), remoteHost = o.optString("remoteHost", "127.0.0.1"), remotePort = o.optInt("remotePort", 8080),
      localPort = o.optInt("localPort", 18080), keyId = o.optString("keyId"), privateKey = o.optString("privateKey"), keyPassphrase = o.optString("keyPassphrase"),
      password = o.optString("password"), lastUsed = o.optLong("lastUsed", 0),
    )
  }
}

/** A private key, kept once: any number of servers log in with it. */
data class SshKey(
  val id: String = UUID.randomUUID().toString(),
  val name: String = "",
  val privateKey: String = "",
  val passphrase: String = "",
  val added: Long = System.currentTimeMillis(),
) {
  fun toJson() = JSONObject().apply {
    put("id", id); put("name", name); put("privateKey", privateKey); put("passphrase", passphrase); put("added", added)
  }

  companion object {
    fun fromJson(o: JSONObject) = SshKey(
      id = o.optString("id", UUID.randomUUID().toString()), name = o.optString("name"), privateKey = o.optString("privateKey"),
      passphrase = o.optString("passphrase"), added = o.optLong("added", 0),
    )
  }
}

/**
 * The servers, the one used last, and the private keys, kept encrypted: AES-GCM with a key that
 * lives in the Android keystore and never leaves it. Passwords and private keys are in there too.
 */
class ProfileStore(context: Context) {
  private val prefs = context.getSharedPreferences("config", Context.MODE_PRIVATE)

  var keys: List<SshKey> = loadKeys()
    private set
  var profiles: List<Profile> = load()
    private set
  var currentId: String? = prefs.getString("current", null)
    private set

  init {
    // older versions kept each server's key with it
    if (profiles.any { it.privateKey.isNotBlank() }) {
      profiles = profiles.map(::adopt)
      save()
    }
  }

  val current: Profile? get() = profiles.firstOrNull { it.id == currentId } ?: profiles.firstOrNull()

  /** a changed one stays where it was in the list; a new one goes last */
  fun upsert(server: Profile) {
    val p = adopt(server)
    profiles = if (profiles.any { it.id == p.id }) profiles.map { if (it.id == p.id) p else it } else profiles + p
    if (currentId == null) currentId = p.id
    save()
  }

  /** A local port no other SSH server here uses: each keeps its own page login (it belongs to the port). */
  fun freeLocalPort(except: String? = null): Int {
    val used = profiles.filter { !it.isDirect && it.id != except }.map { it.localPort }.toSet()
    var port = 18080
    while (port in used) port++
    return port
  }

  fun remove(id: String) {
    profiles = profiles.filter { it.id != id }
    if (currentId == id) currentId = profiles.firstOrNull()?.id
    save()
  }

  /** connecting to it: it's the current one, and the most recently used */
  fun select(id: String) {
    currentId = id
    profiles = profiles.map { if (it.id == id) it.copy(lastUsed = System.currentTimeMillis()) else it }
    save()
  }

  fun key(id: String): SshKey? = if (id.isEmpty()) null else keys.firstOrNull { it.id == id }

  /** the servers that log in with it */
  fun usersOf(keyId: String) = profiles.filter { it.mode == "ssh" && it.keyId == keyId }

  /** The server as the connection needs it: with its key's text. */
  fun resolved(p: Profile): Profile = if (p.mode == "ssh") {
    key(p.keyId)?.let { p.copy(privateKey = it.privateKey, keyPassphrase = it.passphrase) } ?: p.copy(privateKey = "", keyPassphrase = "")
  } else p.copy(privateKey = "", keyPassphrase = "")

  /** a changed one stays where it was; a new one goes last */
  fun upsertKey(k: SshKey) {
    keys = if (keys.any { it.id == k.id }) keys.map { if (it.id == k.id) k else it } else keys + k
    save()
  }

  /** a shared bundle: all new keys and servers land together, with one write */
  fun upsertImported(importedKeys: List<SshKey>, importedProfiles: List<Profile>) {
    keys = importedKeys
    profiles = importedProfiles
    if (currentId == null) currentId = profiles.firstOrNull()?.id
    save()
  }

  /** gone from the list; the servers that used it log in without a key from now on */
  fun removeKey(id: String) {
    keys = keys.filter { it.id != id }
    profiles = profiles.map { if (it.keyId == id) it.copy(keyId = "") else it }
    save()
  }

  /** A key that came with the server (an older version's, a test's) goes into the key list; the same key only once. */
  private fun adopt(p: Profile): Profile {
    val text = p.privateKey.trim()
    if (p.mode != "ssh") return p.copy(keyId = "", privateKey = "", keyPassphrase = "")
    if (text.isEmpty() || key(p.keyId) != null) return p.copy(privateKey = "", keyPassphrase = "")
    val k = keys.firstOrNull { it.privateKey.trim() == text }
      ?: SshKey(name = "${p.title} 的私钥", privateKey = text, passphrase = p.keyPassphrase).also { keys = keys + it }
    return p.copy(keyId = k.id, privateKey = "", keyPassphrase = "")
  }

  private fun loadKeys(): List<SshKey> {
    val enc = prefs.getString("keys", null) ?: return emptyList()
    return try {
      val arr = JSONArray(Crypto.open(enc))
      (0 until arr.length()).map { SshKey.fromJson(arr.getJSONObject(it)) }
    } catch (e: Exception) {
      emptyList()
    }
  }

  private fun load(): List<Profile> {
    val enc = prefs.getString("profiles", null) ?: return emptyList()
    return try {
      val arr = JSONArray(Crypto.open(enc))
      (0 until arr.length()).map { Profile.fromJson(arr.getJSONObject(it)) }
    } catch (e: Exception) {
      emptyList()
    }
  }

  private fun save() {
    val arr = JSONArray().apply { profiles.forEach { put(it.toJson()) } }
    val ks = JSONArray().apply { keys.forEach { put(it.toJson()) } }
    // commit, not apply: the keys and the servers that point at them must land together
    prefs.edit().putString("keys", Crypto.seal(ks.toString())).putString("profiles", Crypto.seal(arr.toString())).putString("current", currentId).commit()
  }
}

/** SSH host keys seen before (first use is trusted, a change afterwards is refused), like known_hosts. */
class KnownHosts(context: Context) {
  private val prefs = context.getSharedPreferences("known_hosts", Context.MODE_PRIVATE)
  fun get(host: String, port: Int): String? = prefs.getString("$host:$port", null)
  fun put(host: String, port: Int, fingerprint: String) = prefs.edit().putString("$host:$port", fingerprint).apply()
  fun forget(host: String, port: Int) = prefs.edit().remove("$host:$port").apply()
}

object Crypto {
  private const val ALIAS = "tmux-web-config"

  private fun key(): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    gen.init(
      KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return gen.generateKey()
  }

  fun seal(text: String): String {
    val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
    val ct = c.doFinal(text.toByteArray())
    return Base64.encodeToString(c.iv + ct, Base64.NO_WRAP)
  }

  fun open(data: String): String {
    val all = Base64.decode(data, Base64.NO_WRAP)
    val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, all, 0, 12)) }
    return String(c.doFinal(all, 12, all.size - 12))
  }
}

/**
 * Each server keeps its own login, all of them at once (several can be open side by side).
 *
 * WebView has one cookie jar for the whole app, and cookies don't tell ports apart: every forwarded
 * server (http://127.0.0.1:<its port>) would share one tmux-web login (tw_sid), each one pushing the
 * other's out. So each forwarded server (SSH, EasyTier) gets a loopback address of its own,
 * 127.0.x.y: Linux routes all of 127/8 to lo, so the forward binds there with no setup, and the jar
 * keeps cookies apart by host. Like 127.0.0.1, all of 127/8 counts as a secure context.
 *
 * Why not separate WebView profiles (androidx.webkit MULTI_PROFILE, like the iOS app's separate
 * data stores): a new dependency, only on recent WebViews (so a fallback is needed anyway), and the
 * service would have to hop to the main thread for every server's cookie for the alerts and
 * downloads. The loopback address works on every WebView, and everything just asks the one jar.
 *
 * Direct servers keep their own address (their host tells them apart already; two direct servers
 * on one host but different ports still share a login, as in any browser).
 *
 * An address is never handed out twice (a deleted server's leftovers can't log in a new one).
 */
object Logins {
  private const val OWNER = "owner"
  private const val NEXT = "next"
  private const val MIGRATED = "migrated"

  /** the n-th loopback address: 1 is 127.0.0.1; .0 and .255 are skipped */
  fun address(n: Int) = "127.0.${(n shr 8) and 255}.${n and 255}"

  /** the loopback address [p]'s forward listens on (a new server gets the next free one) */
  @Synchronized fun host(context: Context, p: Profile): String {
    val prefs = context.getSharedPreferences("loopback", Context.MODE_PRIVATE)
    prefs.getInt(p.id, 0).takeIf { it > 0 }?.let { return address(it) }
    var n = maxOf(2, prefs.getInt(NEXT, 2))
    while ((n and 255) == 0 || (n and 255) == 255) n++
    prefs.edit().putInt(p.id, n).putInt(NEXT, n + 1).commit()
    return address(n)
  }

  /** where [p]'s page is: its direct address, or its forward */
  fun base(context: Context, p: Profile): String =
    if (p.isDirect) p.directBase ?: p.directUrl else "http://${host(context, p)}:${p.localPort}"

  private fun site(context: Context, p: Profile) = if (p.isDirect) p.directBase ?: p.directUrl else "http://${host(context, p)}"

  /**
   * Once, from the old scheme (one server at a time, its cookies in the jar, the others' put away
   * sealed): the server that has the jar now keeps 127.0.0.1, so its login and its page settings
   * (localStorage, which belongs to 127.0.0.1:<port>) stay; the others' logins go back into the jar
   * on their new addresses (their page settings start over: those belonged to the old address).
   */
  @Synchronized fun migrate(context: Context, all: List<Profile>, current: String?) {
    val loop = context.getSharedPreferences("loopback", Context.MODE_PRIVATE)
    if (loop.getBoolean(MIGRATED, false)) return
    val prefs = context.getSharedPreferences("logins", Context.MODE_PRIVATE)
    // no owner yet (a version before the swapping): the jar is the server used last
    val owner = prefs.getString(OWNER, null) ?: current
    all.firstOrNull { it.id == owner && !it.isDirect }?.let { if (!loop.contains(it.id)) loop.edit().putInt(it.id, 1).commit() }
    val cm = android.webkit.CookieManager.getInstance()
    for (p in all) {
      if (p.id == owner) continue
      val saved = prefs.getString(p.id, null)?.let { runCatching { Crypto.open(it) }.getOrNull() } ?: continue
      for (c in saved.split(';').map { it.trim() }.filter { it.contains('=') }) {
        cm.setCookie(site(context, p), "$c; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 24 * 3600}")
      }
    }
    cm.flush()
    prefs.edit().clear().commit()
    loop.edit().putBoolean(MIGRATED, true).commit()
  }

  /** A deleted server's login goes with it (its address is never used again). */
  fun forget(context: Context, p: Profile) {
    val loop = context.getSharedPreferences("loopback", Context.MODE_PRIVATE)
    val n = loop.getInt(p.id, 0)
    // a forwarded server never opened has no address and no login
    if (!p.isDirect && n == 0) return
    val url = if (p.isDirect) site(context, p) else "http://${address(n)}"
    val cm = android.webkit.CookieManager.getInstance()
    // no way to remove one host's cookies: expire each by name
    cm.getCookie(url)?.split(';')?.map { it.substringBefore('=').trim() }?.filter { it.isNotEmpty() }?.forEach {
      cm.setCookie(url, "$it=; Path=/; Max-Age=0")
    }
    cm.flush()
    if (!p.isDirect) loop.edit().remove(p.id).apply()
  }
}
