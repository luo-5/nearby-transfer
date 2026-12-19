package io.github.nearbytransfer.android.library;

import org.json.JSONArray;
import org.json.JSONObject;

import io.github.nearbytransfer.android.CryptoUtil;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

public class WebDavClient {

    public interface EventListener {
        void onLibraryChanged(String shareId, String eventType, String filename);
        void onConnected();
        void onError(Exception e);
    }

    public interface ProgressListener {
        void onProgress(long transferredBytes, long totalBytes);
    }

    public static class ShareInfo {
        public final String id;
        public final String name;
        public final boolean readOnly;

        public ShareInfo(String id, String name, boolean readOnly) {
            this.id = id;
            this.name = name;
            this.readOnly = readOnly;
        }
    }

    public static class WebDavItem {
        public final String name;
        public final boolean isDirectory;
        public final long size;
        public final long lastModified;
        public final String downloadUrl;

        public WebDavItem(String name, boolean isDirectory, long size, long lastModified, String downloadUrl) {
            this.name = name;
            this.isDirectory = isDirectory;
            this.size = size;
            this.lastModified = lastModified;
            this.downloadUrl = downloadUrl;
        }
    }

    public static class SessionResult {
        public final boolean ok;
        public final String token;
        public final List<ShareInfo> shares;
        public final String error;

        public SessionResult(boolean ok, String token, List<ShareInfo> shares, String error) {
            this.ok = ok;
            this.token = token;
            this.shares = shares != null ? shares : Collections.emptyList();
            this.error = error;
        }
    }

    public static SessionResult authenticate(String serverIp, int port, String deviceId, String signingPrivateKeyPem) {
        if (signingPrivateKeyPem == null || signingPrivateKeyPem.isEmpty()) {
            return new SessionResult(false, null, null, "缺少本机签名私钥，无法完成库认证");
        }
        HttpURLConnection conn = null;
        try {
            URL url = new URL("https://" + serverIp + ":" + port + "/api/session");
            conn = (HttpURLConnection) url.openConnection();
            configureSsl(conn);
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(5000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");

            long timestamp = System.currentTimeMillis();
            String nonce = newAuthNonce();
            // Must stay byte-for-byte identical to the desktop handshake payload.
            String signature = CryptoUtil.sign(
                "nearby-transfer:library-auth:" + deviceId + ":" + timestamp + ":" + nonce,
                signingPrivateKeyPem);

            JSONObject requestJson = new JSONObject();
            requestJson.put("deviceId", deviceId);
            requestJson.put("timestamp", timestamp);
            requestJson.put("nonce", nonce);
            requestJson.put("signature", signature);
            byte[] bodyBytes = requestJson.toString().getBytes(StandardCharsets.UTF_8);

            try (OutputStream out = conn.getOutputStream()) {
                out.write(bodyBytes);
                out.flush();
            }

            int code = conn.getResponseCode();
            capturePin(conn);
            InputStream in = (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream();
            String responseStr = readString(in);

            if (code < 200 || code >= 300) {
                String errMsg = "HTTP " + code;
                try {
                    JSONObject errObj = new JSONObject(responseStr);
                    if (errObj.has("error")) errMsg = errObj.getString("error");
                } catch (Exception ignored) {}
                return new SessionResult(false, null, null, errMsg);
            }

            JSONObject json = new JSONObject(responseStr);
            String token = json.optString("token", "");
            List<ShareInfo> shares = new ArrayList<>();
            JSONArray sharesArr = json.optJSONArray("shares");
            if (sharesArr != null) {
                for (int i = 0; i < sharesArr.length(); i++) {
                    JSONObject s = sharesArr.getJSONObject(i);
                    shares.add(new ShareInfo(
                        s.optString("id", "default-share"),
                        s.optString("name", "共享库"),
                        s.optBoolean("readOnly", false)
                    ));
                }
            }
            return new SessionResult(true, token, shares, null);
        } catch (Exception e) {
            return new SessionResult(false, null, null, e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static List<WebDavItem> listFiles(String serverIp, int port, String token, String shareId, String subPath) throws Exception {
        ensureEndpointPinnedBeforeToken(serverIp, port);
        HttpURLConnection conn = null;
        try {
            String pathParam = subPath == null ? "" : URLEncoder.encode(subPath, "UTF-8");
            String shareParam = shareId == null ? "default-share" : URLEncoder.encode(shareId, "UTF-8");
            URL url = new URL("https://" + serverIp + ":" + port + "/api/list?shareId=" + shareParam + "&path=" + pathParam);
            conn = (HttpURLConnection) url.openConnection();
            configureSsl(conn);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(5000);
            conn.setRequestProperty("Authorization", "Bearer " + token);

            int code = conn.getResponseCode();
            capturePin(conn);
            if (code != 200) {
                throw new IllegalStateException("读取目录失败 (HTTP " + code + ")");
            }

            String responseStr = readString(conn.getInputStream());
            JSONObject json = new JSONObject(responseStr);
            JSONArray itemsArr = json.optJSONArray("items");
            List<WebDavItem> result = new ArrayList<>();
            if (itemsArr != null) {
                for (int i = 0; i < itemsArr.length(); i++) {
                    JSONObject item = itemsArr.getJSONObject(i);
                    result.add(new WebDavItem(
                        item.optString("name"),
                        item.optBoolean("isDirectory", false),
                        item.optLong("size", 0),
                        item.optLong("mtime", 0),
                        item.optString("downloadUrl")
                    ));
                }
            }
            return result;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static void downloadFile(String serverIp, int port, String token, String downloadUrl, File destFile, ProgressListener listener) throws Exception {
        downloadFile(serverIp, port, token, downloadUrl, destFile, listener, null, null);
    }

    public static void downloadFile(String serverIp, int port, String token, String downloadUrl, File destFile, ProgressListener listener, java.util.concurrent.atomic.AtomicBoolean cancelSignal, java.util.concurrent.atomic.AtomicBoolean pauseSignal) throws Exception {
        File parent = destFile.getParentFile();
        if (parent != null && !parent.exists()) {
            parent.mkdirs();
        }
        File target = uniqueFile(parent, destFile.getName());
        File tempFile = new File(parent, "." + target.getName() + "." + newAuthNonce() + ".tmp");
        try {
            try (FileOutputStream out = new FileOutputStream(tempFile)) {
                downloadToStream(serverIp, port, token, downloadUrl, out, listener, cancelSignal, pauseSignal);
                out.flush();
            }
            if (!tempFile.renameTo(target)) {
                throw new IllegalStateException("无法写入目标文件：" + target.getName());
            }
        } catch (Exception e) {
            if (tempFile.exists()) tempFile.delete();
            throw e;
        }
    }

    public static void downloadToStream(
        String serverIp,
        int port,
        String token,
        String downloadUrl,
        OutputStream out,
        ProgressListener listener,
        java.util.concurrent.atomic.AtomicBoolean cancelSignal,
        java.util.concurrent.atomic.AtomicBoolean pauseSignal
    ) throws Exception {
        ensureEndpointPinnedBeforeToken(serverIp, port);
        URL url = validateSameOriginUrl(serverIp, port, downloadUrl);
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) url.openConnection();
            configureSsl(conn);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(30000);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Authorization", "Bearer " + token);

            int code = conn.getResponseCode();
            capturePin(conn);
            if (code != 200) {
                throw new IllegalStateException("下载失败 (HTTP " + code + ")");
            }

            long totalBytes = conn.getContentLengthLong();
            try (InputStream in = conn.getInputStream()) {
                byte[] buffer = new byte[64 * 1024];
                long transferred = 0;
                int read;
                while ((read = in.read(buffer)) != -1) {
                    if (cancelSignal != null && cancelSignal.get()) {
                        throw new InterruptedException("用户已取消下载");
                    }
                    while (pauseSignal != null && pauseSignal.get()) {
                        if (cancelSignal != null && cancelSignal.get()) {
                            throw new InterruptedException("用户已取消下载");
                        }
                        Thread.sleep(100);
                    }
                    out.write(buffer, 0, read);
                    transferred += read;
                    if (listener != null) {
                        listener.onProgress(transferred, totalBytes);
                    }
                }
                out.flush();
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static URL validateSameOriginUrl(String serverIp, int port, String relativePath) throws Exception {
        if (serverIp == null || serverIp.trim().isEmpty() || port < 1 || port > 65535) {
            throw new IllegalArgumentException("Invalid WebDAV server endpoint");
        }
        if (relativePath == null || !relativePath.startsWith("/") || relativePath.startsWith("//")) {
            throw new IllegalArgumentException("Download URL must be a relative path starting with /");
        }
        for (int i = 0; i < relativePath.length(); i++) {
            char c = relativePath.charAt(i);
            if (c == '@' || c == '\\' || c <= 0x20 || c == 0x7f) {
                throw new IllegalArgumentException("Download URL contains forbidden characters");
            }
        }
        String pathOnly = relativePath;
        int q = pathOnly.indexOf('?');
        if (q >= 0) pathOnly = pathOnly.substring(0, q);
        int h = pathOnly.indexOf('#');
        if (h >= 0) pathOnly = pathOnly.substring(0, h);
        for (String seg : pathOnly.split("/")) {
            String decoded = java.net.URLDecoder.decode(seg, "UTF-8");
            if ("..".equals(decoded) || ".".equals(decoded) || decoded.indexOf('/') >= 0 || decoded.indexOf('\\') >= 0) {
                throw new IllegalArgumentException("Download URL contains traversal segment");
            }
        }
        URL base = new URL("https", serverIp, port, "/");
        URL url = new URL("https", serverIp, port, relativePath);
        if (!"https".equalsIgnoreCase(url.getProtocol())
            || url.getUserInfo() != null
            || !base.getHost().equalsIgnoreCase(url.getHost())
            || url.getPort() != port) {
            throw new IllegalArgumentException("Download URL escapes target origin");
        }
        return url;
    }

    private static File uniqueFile(File dir, String name) {
        String safe = (name == null || name.trim().isEmpty()) ? "file" : name;
        File candidate = new File(dir, safe);
        if (!candidate.exists()) return candidate;
        int dot = safe.lastIndexOf('.');
        String stem = dot > 0 ? safe.substring(0, dot) : safe;
        String ext = dot > 0 ? safe.substring(dot) : "";
        for (int i = 1; i <= 1000; i++) {
            File alt = new File(dir, stem + " (" + i + ")" + ext);
            if (!alt.exists()) return alt;
        }
        return new File(dir, stem + "-" + newAuthNonce().substring(0, 8) + ext);
    }

    private static void ensureEndpointPinnedBeforeToken(String serverIp, int port) {
        WebDavPinStore store = pinStore;
        if (store != null && store.get(serverIp, port) == null) {
            throw new IllegalStateException("桌面端证书尚未通过首次认证固定，请先重新连接认证。");
        }
    }

    public static void uploadFile(String serverIp, int port, String token, String shareId, String subPath, String fileName, InputStream inStream, long length, ProgressListener listener) throws Exception {
        uploadFile(serverIp, port, token, shareId, subPath, fileName, inStream, length, listener, null, null);
    }

    public static void uploadFile(String serverIp, int port, String token, String shareId, String subPath, String fileName, InputStream inStream, long length, ProgressListener listener, java.util.concurrent.atomic.AtomicBoolean cancelSignal, java.util.concurrent.atomic.AtomicBoolean pauseSignal) throws Exception {
        ensureEndpointPinnedBeforeToken(serverIp, port);
        HttpURLConnection conn = null;
        try {
            StringBuilder pathBuilder = new StringBuilder();
            if (subPath != null && !subPath.trim().isEmpty()) {
                String[] parts = subPath.replace('\\', '/').split("/");
                for (String part : parts) {
                    if (!part.isEmpty()) {
                        pathBuilder.append("/").append(URLEncoder.encode(part, "UTF-8").replace("+", "%20"));
                    }
                }
            }
            pathBuilder.append("/").append(URLEncoder.encode(fileName, "UTF-8").replace("+", "%20"));
            String fullUrl = "https://" + serverIp + ":" + port + "/webdav/" + shareId + pathBuilder.toString();
            URL url = new URL(fullUrl);
            conn = (HttpURLConnection) url.openConnection();
            configureSsl(conn);
            conn.setRequestMethod("PUT");
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(60000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/octet-stream");
            if (length > 0) {
                conn.setFixedLengthStreamingMode(length);
            } else {
                conn.setChunkedStreamingMode(64 * 1024);
            }

            try (OutputStream out = conn.getOutputStream()) {
                byte[] buffer = new byte[64 * 1024];
                long transferred = 0;
                int read;
                while ((read = inStream.read(buffer)) != -1) {
                    if (cancelSignal != null && cancelSignal.get()) {
                        throw new InterruptedException("用户已取消上传");
                    }
                    while (pauseSignal != null && pauseSignal.get()) {
                        if (cancelSignal != null && cancelSignal.get()) {
                            throw new InterruptedException("用户已取消上传");
                        }
                        Thread.sleep(100);
                    }
                    out.write(buffer, 0, read);
                    transferred += read;
                    if (listener != null) {
                        listener.onProgress(transferred, length);
                    }
                }
                out.flush();
            }

            int code = conn.getResponseCode();
            capturePin(conn);
            if (code != 200 && code != 201) {
                String err = readString(conn.getErrorStream());
                throw new IllegalStateException("上传失败 (HTTP " + code + "): " + err);
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static void createDirectory(String serverIp, int port, String token, String shareId, String subPath, String dirName) throws Exception {
        ensureEndpointPinnedBeforeToken(serverIp, port);
        HttpURLConnection conn = null;
        try {
            StringBuilder pathBuilder = new StringBuilder();
            if (subPath != null && !subPath.trim().isEmpty()) {
                String[] parts = subPath.replace('\\', '/').split("/");
                for (String part : parts) {
                    if (!part.isEmpty()) {
                        pathBuilder.append("/").append(URLEncoder.encode(part, "UTF-8").replace("+", "%20"));
                    }
                }
            }
            pathBuilder.append("/").append(URLEncoder.encode(dirName, "UTF-8").replace("+", "%20"));
            String fullUrl = "https://" + serverIp + ":" + port + "/webdav/" + shareId + pathBuilder.toString();
            URL url = new URL(fullUrl);
            conn = (HttpURLConnection) url.openConnection();
            configureSsl(conn);
            conn.setRequestMethod("MKCOL");
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(5000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            int code = conn.getResponseCode();
            capturePin(conn);
            if (code != 200 && code != 201 && code != 204) {
                String err = readString(conn.getErrorStream());
                throw new IllegalStateException("创建文件夹失败 (HTTP " + code + "): " + err);
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static void deleteItem(String serverIp, int port, String token, String shareId, String subPath, String itemName) throws Exception {
        ensureEndpointPinnedBeforeToken(serverIp, port);
        HttpURLConnection conn = null;
        try {
            StringBuilder pathBuilder = new StringBuilder();
            if (subPath != null && !subPath.trim().isEmpty()) {
                String[] parts = subPath.replace('\\', '/').split("/");
                for (String part : parts) {
                    if (!part.isEmpty()) {
                        pathBuilder.append("/").append(URLEncoder.encode(part, "UTF-8").replace("+", "%20"));
                    }
                }
            }
            pathBuilder.append("/").append(URLEncoder.encode(itemName, "UTF-8").replace("+", "%20"));
            String fullUrl = "https://" + serverIp + ":" + port + "/webdav/" + shareId + pathBuilder.toString();
            URL url = new URL(fullUrl);
            conn = (HttpURLConnection) url.openConnection();
            configureSsl(conn);
            conn.setRequestMethod("DELETE");
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(5000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            int code = conn.getResponseCode();
            capturePin(conn);
            if (code != 200 && code != 204) {
                String err = readString(conn.getErrorStream());
                throw new IllegalStateException("删除失败 (HTTP " + code + "): " + err);
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static void subscribeEvents(String serverIp, int port, String token, EventListener listener, java.util.concurrent.atomic.AtomicBoolean cancelSignal) {
        try {
            ensureEndpointPinnedBeforeToken(serverIp, port);
        } catch (Exception e) {
            if (listener != null) listener.onError(e);
            return;
        }
        HttpURLConnection conn = null;
        try {
            URL url = new URL("https://" + serverIp + ":" + port + "/api/events");
            conn = (HttpURLConnection) url.openConnection();
            configureSsl(conn);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(0);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "text/event-stream");

            int code = conn.getResponseCode();
            capturePin(conn);
            if (code != 200) {
                if (listener != null) listener.onError(new IllegalStateException("SSE 订阅连接失败 (HTTP " + code + ")"));
                return;
            }

            try (java.io.BufferedReader reader = new java.io.BufferedReader(new java.io.InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                if (listener != null) listener.onConnected();
                String line;
                String currentEvent = "message";
                while (!cancelSignal.get() && (line = reader.readLine()) != null) {
                    line = line.trim();
                    if (line.isEmpty()) {
                        currentEvent = "message";
                        continue;
                    }
                    if (line.startsWith(":")) {
                        continue;
                    }
                    if (line.startsWith("event:")) {
                        currentEvent = line.substring(6).trim();
                        continue;
                    }
                    if (line.startsWith("data:")) {
                        String dataStr = line.substring(5).trim();
                        if ("change".equals(currentEvent) || dataStr.contains("\"change\"")) {
                            String shareId = "default-share";
                            String eventType = "change";
                            String filename = "";
                            try {
                                JSONObject obj = new JSONObject(dataStr);
                                shareId = obj.optString("shareId", "default-share");
                                eventType = obj.optString("eventType", "change");
                                filename = obj.optString("filename", "");
                            } catch (Exception ignored) {}
                            if (listener != null) {
                                listener.onLibraryChanged(shareId, eventType, filename);
                            }
                        }
                    }
                }
            }
        } catch (Exception e) {
            if (!cancelSignal.get() && listener != null) {
                listener.onError(e);
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String newAuthNonce() {
        byte[] bytes = new byte[16];
        new SecureRandom().nextBytes(bytes);
        StringBuilder builder = new StringBuilder(32);
        for (byte b : bytes) {
            builder.append(String.format(Locale.ROOT, "%02x", b));
        }
        return builder.toString();
    }

    private static String readString(InputStream in) {
        if (in == null) return "";
        try (ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int r;
            while ((r = in.read(buf)) != -1) {
                out.write(buf, 0, r);
            }
            return out.toString(StandardCharsets.UTF_8.name());
        } catch (Exception e) {
            return "";
        }
    }

    // Endpoint -> certificate pin persistence. Callers must initialize this
    // once (initPins) from a writable app directory.
    private static volatile WebDavPinStore pinStore = null;
    // Fingerprint observed by the recording trust manager during the current
    // connection attempt (trust-on-first-use capture).
    private static final ThreadLocal<String> OBSERVED_FINGERPRINT = new ThreadLocal<>();

    public static void initPins(java.io.File file) {
        pinStore = new WebDavPinStore(file);
    }

    private static synchronized javax.net.ssl.SSLSocketFactory buildPinnedFactory(String expectedFingerprint) {
        try {
            TrustManager[] pinned = new TrustManager[]{
                new X509TrustManager() {
                    public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[]{}; }
                    public void checkClientTrusted(X509Certificate[] certs, String authType) { }
                    public void checkServerTrusted(X509Certificate[] certs, String authType) throws java.security.cert.CertificateException {
                        if (certs == null || certs.length == 0) {
                            throw new java.security.cert.CertificateException("Empty certificate chain");
                        }
                        try {
                            String observed = sha256Hex(certs[0].getEncoded());
                            // The pinned fingerprint is the endpoint identity: the
                            // hostname check is intentionally not consulted for
                            // self-signed LAN certificates.
                            if (!MessageDigest.isEqual(
                                    observed.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8),
                                    expectedFingerprint.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8))) {
                                throw new java.security.cert.CertificateException(
                                    "Desktop certificate changed; re-pair the device to trust it again");
                            }
                        } catch (java.security.cert.CertificateException ce) {
                            throw ce;
                        } catch (Exception e) {
                            throw new java.security.cert.CertificateException("Failed to process certificate", e);
                        }
                    }
                }
            };
            SSLContext sc = SSLContext.getInstance("TLS");
            sc.init(null, pinned, new SecureRandom());
            return sc.getSocketFactory();
        } catch (Exception e) {
            throw new IllegalStateException("Unable to initialize pinned TLS context", e);
        }
    }

    private static synchronized javax.net.ssl.SSLSocketFactory buildRecordingFactory() {
        try {
            TrustManager[] recording = new TrustManager[]{
                new X509TrustManager() {
                    public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[]{}; }
                    public void checkClientTrusted(X509Certificate[] certs, String authType) { }
                    public void checkServerTrusted(X509Certificate[] certs, String authType) throws java.security.cert.CertificateException {
                        // First connection to this endpoint: record what was
                        // presented so capturePin() can persist the pin. The
                        // recorded certificate is not yet trusted for later
                        // connections; the pin enforces it from now on.
                        if (certs != null && certs.length > 0) {
                            try {
                                OBSERVED_FINGERPRINT.set(sha256Hex(certs[0].getEncoded()));
                            } catch (Exception e) {
                                throw new java.security.cert.CertificateException("Failed to encode certificate", e);
                            }
                        }
                    }
                }
            };
            SSLContext sc = SSLContext.getInstance("TLS");
            sc.init(null, recording, new SecureRandom());
            return sc.getSocketFactory();
        } catch (Exception e) {
            throw new IllegalStateException("Unable to initialize TLS context", e);
        }
    }

    private static String pinnedFingerprintFor(HttpURLConnection conn) {
        WebDavPinStore store = pinStore;
        if (store == null) return null;
        return store.get(conn.getURL().getHost(), conn.getURL().getPort());
    }

    private static void capturePin(HttpURLConnection conn) {
        WebDavPinStore store = pinStore;
        String observed = OBSERVED_FINGERPRINT.get();
        OBSERVED_FINGERPRINT.remove();
        if (store == null || observed == null) return;
        String host = conn.getURL().getHost();
        int port = conn.getURL().getPort();
        if (store.get(host, port) == null) {
            store.put(host, port, observed);
        }
    }

    private static String sha256Hex(byte[] data) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(data);
            StringBuilder builder = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                builder.append(String.format(Locale.ROOT, "%02x", b));
            }
            return builder.toString();
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    private static void configureSsl(HttpURLConnection conn) {
        if (conn instanceof HttpsURLConnection) {
            HttpsURLConnection https = (HttpsURLConnection) conn;
            OBSERVED_FINGERPRINT.remove();
            String expected = pinnedFingerprintFor(conn);
            if (expected != null) {
                https.setSSLSocketFactory(buildPinnedFactory(expected));
            } else {
                // No pin yet: record the presented certificate; every later
                // connection to this endpoint fails closed unless the
                // certificate still matches the recorded pin.
                https.setSSLSocketFactory(buildRecordingFactory());
            }
            // The certificate pin is the endpoint identity check; the default
            // hostname verifier would reject self-signed LAN certificates
            // whose SAN list does not include the current DHCP address.
            https.setHostnameVerifier((hostname, session) -> true);
        }
    }
}
