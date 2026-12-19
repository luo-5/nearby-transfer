package io.github.nearbytransfer.android.provider;

import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.DocumentsProvider;
import android.webkit.MimeTypeMap;

import io.github.nearbytransfer.android.DeviceConfig;
import io.github.nearbytransfer.android.R;
import io.github.nearbytransfer.android.library.WebDavClient;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.Collections;
import java.util.List;

public class NearbyDocumentsProvider extends DocumentsProvider {

    public static final String AUTHORITY = "io.github.nearbytransfer.android.documents";
    private static final String ROOT_ID = "root";
    private static final String DEFAULT_SHARE_ID = "default-share";

    private static final String[] DEFAULT_ROOT_PROJECTION = new String[] {
        DocumentsContract.Root.COLUMN_ROOT_ID,
        DocumentsContract.Root.COLUMN_DOCUMENT_ID,
        DocumentsContract.Root.COLUMN_TITLE,
        DocumentsContract.Root.COLUMN_SUMMARY,
        DocumentsContract.Root.COLUMN_FLAGS,
        DocumentsContract.Root.COLUMN_MIME_TYPES,
        DocumentsContract.Root.COLUMN_AVAILABLE_BYTES,
        DocumentsContract.Root.COLUMN_ICON
    };

    private static final String[] DEFAULT_DOCUMENT_PROJECTION = new String[] {
        DocumentsContract.Document.COLUMN_DOCUMENT_ID,
        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE,
        DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        DocumentsContract.Document.COLUMN_FLAGS,
        DocumentsContract.Document.COLUMN_SIZE
    };

    @Override
    public boolean onCreate() {
        java.io.File pinsFile = new java.io.File(getContext().getFilesDir(), "webdav-pins.properties");
        WebDavClient.initPins(pinsFile);
        return true;
    }

    private String getTargetServerIp() {
        Context ctx = getContext();
        if (ctx == null) return null;
        return ctx.getSharedPreferences("nearby-transfer", Context.MODE_PRIVATE)
            .getString("target_server_ip", null);
    }

    private int getTargetServerPort() {
        return 56578;
    }

    private String getDeviceId() {
        Context ctx = getContext();
        if (ctx == null) return null;
        try {
            return DeviceConfig.loadOrCreate(ctx).deviceId;
        } catch (Exception e) {
            return ctx.getSharedPreferences("nearby-transfer", Context.MODE_PRIVATE)
                .getString("device_id", null);
        }
    }

    private String getSessionToken() {
        Context ctx = getContext();
        if (ctx == null) return null;
        String host = getTargetServerIp();
        if (host == null || host.isEmpty()) return null;
        try {
            DeviceConfig config = DeviceConfig.loadOrCreate(ctx);
            if (config.deviceId == null || config.signingPrivateKey == null) return null;
            WebDavClient.SessionResult res = WebDavClient.authenticate(
                host,
                getTargetServerPort(),
                config.deviceId,
                config.signingPrivateKey
            );
            if (res.ok) {
                return res.token;
            }
        } catch (Exception ignored) {}
        return null;
    }

    @Override
    public Cursor queryRoots(String[] projection) {
        MatrixCursor result = new MatrixCursor(projection != null ? projection : DEFAULT_ROOT_PROJECTION);
        MatrixCursor.RowBuilder row = result.newRow();
        row.add(DocumentsContract.Root.COLUMN_ROOT_ID, ROOT_ID);
        row.add(DocumentsContract.Root.COLUMN_DOCUMENT_ID, ROOT_ID);
        Context ctx = getContext();
        row.add(DocumentsContract.Root.COLUMN_TITLE, ctx != null ? ctx.getString(R.string.saf_root_title) : "Nearby Transfer (PC Library)");
        row.add(DocumentsContract.Root.COLUMN_SUMMARY, ctx != null ? ctx.getString(R.string.saf_root_summary) : "PC Controlled WebDAV / NAS Shared Folder");
        row.add(DocumentsContract.Root.COLUMN_FLAGS,
            DocumentsContract.Root.FLAG_SUPPORTS_CREATE |
            DocumentsContract.Root.FLAG_SUPPORTS_IS_CHILD
        );
        row.add(DocumentsContract.Root.COLUMN_MIME_TYPES, "*/*");
        row.add(DocumentsContract.Root.COLUMN_ICON, R.drawable.app_icon);
        return result;
    }

    @Override
    public Cursor queryDocument(String documentId, String[] projection) throws FileNotFoundException {
        MatrixCursor result = new MatrixCursor(projection != null ? projection : DEFAULT_DOCUMENT_PROJECTION);
        includeDocument(result, documentId);
        return result;
    }

    @Override
    public Cursor queryChildDocuments(String parentDocumentId, String[] projection, String sortOrder) throws FileNotFoundException {
        MatrixCursor result = new MatrixCursor(projection != null ? projection : DEFAULT_DOCUMENT_PROJECTION);
        String token = getSessionToken();
        if (token == null) {
            return result;
        }

        try {
            String subPath = ROOT_ID.equals(parentDocumentId) ? "" : parentDocumentId;
            List<WebDavClient.WebDavItem> items = WebDavClient.listFiles(getTargetServerIp(), getTargetServerPort(), token, DEFAULT_SHARE_ID, subPath);
            for (WebDavClient.WebDavItem item : items) {
                String docId = subPath.isEmpty() ? item.name : (subPath + "/" + item.name);
                MatrixCursor.RowBuilder row = result.newRow();
                row.add(DocumentsContract.Document.COLUMN_DOCUMENT_ID, docId);
                row.add(DocumentsContract.Document.COLUMN_DISPLAY_NAME, item.name);
                row.add(DocumentsContract.Document.COLUMN_SIZE, item.size);
                row.add(DocumentsContract.Document.COLUMN_MIME_TYPE, item.isDirectory ? DocumentsContract.Document.MIME_TYPE_DIR : getMimeType(item.name));
                row.add(DocumentsContract.Document.COLUMN_LAST_MODIFIED, item.lastModified > 0 ? item.lastModified : System.currentTimeMillis());
                row.add(DocumentsContract.Document.COLUMN_FLAGS, DocumentsContract.Document.FLAG_SUPPORTS_DELETE | DocumentsContract.Document.FLAG_SUPPORTS_WRITE);
            }
        } catch (Exception ignored) {}
        return result;
    }

    @Override
    public ParcelFileDescriptor openDocument(String documentId, String mode, CancellationSignal signal) throws FileNotFoundException {
        Context context = getContext();
        if (context == null) throw new FileNotFoundException("Context is null");
        String validId = validateDocumentId(documentId);

        File cacheDir = new File(context.getCacheDir(), "webdav_cache");
        if (!cacheDir.exists()) cacheDir.mkdirs();

        String safeFileName = cacheFileNameFor(validId);
        File localCachedFile = new File(cacheDir, safeFileName);

        String token = getSessionToken();
        if (token != null) {
            try {
                String downloadUrl = "/webdav/" + DEFAULT_SHARE_ID + "/" + Uri.encode(validId, "/");
                try (FileOutputStream out = new FileOutputStream(localCachedFile)) {
                    WebDavClient.downloadToStream(getTargetServerIp(), getTargetServerPort(), token, downloadUrl, out, null, null, null);
                }
            } catch (Exception e) {
                if (localCachedFile.exists()) localCachedFile.delete();
                throw new FileNotFoundException("Failed to fetch fresh remote file: " + e.getMessage());
            }
        } else {
            throw new FileNotFoundException("Not authenticated to fetch remote file");
        }

        if (!localCachedFile.exists()) {
            throw new FileNotFoundException("Remote file does not exist on active share");
        }

        int accessMode = ParcelFileDescriptor.parseMode(mode);
        return ParcelFileDescriptor.open(localCachedFile, accessMode);
    }

    static String validateDocumentId(String documentId) throws FileNotFoundException {
        if (documentId == null || documentId.trim().isEmpty() || ROOT_ID.equals(documentId)) {
            throw new FileNotFoundException("Invalid document ID");
        }
        if (documentId.startsWith("/") || documentId.contains("\\")) {
            throw new FileNotFoundException("Invalid document ID path");
        }
        for (int i = 0; i < documentId.length(); i++) {
            char c = documentId.charAt(i);
            if (c < 0x20 || c == 0x7f) {
                throw new FileNotFoundException("Control character in document ID");
            }
        }
        for (String segment : documentId.split("/")) {
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
                throw new FileNotFoundException("Traversal segment in document ID");
            }
        }
        return documentId;
    }

    private static String cacheFileNameFor(String documentId) {
        try {
            byte[] hash = java.security.MessageDigest.getInstance("SHA-256")
                .digest(documentId.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(16);
            for (int i = 0; i < 8; i++) {
                hex.append(String.format(java.util.Locale.ROOT, "%02x", hash[i]));
            }
            int slash = documentId.lastIndexOf('/');
            String base = (slash >= 0 ? documentId.substring(slash + 1) : documentId)
                .replaceAll("[^A-Za-z0-9._-]", "_");
            if (base.isEmpty() || ".".equals(base) || "..".equals(base)) base = "file";
            return hex + "_" + base;
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    private void includeDocument(MatrixCursor result, String documentId) {
        MatrixCursor.RowBuilder row = result.newRow();
        row.add(DocumentsContract.Document.COLUMN_DOCUMENT_ID, documentId);
        if (ROOT_ID.equals(documentId)) {
            Context ctx = getContext();
            row.add(DocumentsContract.Document.COLUMN_DISPLAY_NAME, ctx != null ? ctx.getString(R.string.saf_doc_title) : "PC Shared Library");
            row.add(DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.MIME_TYPE_DIR);
            row.add(DocumentsContract.Document.COLUMN_FLAGS, DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE);
            row.add(DocumentsContract.Document.COLUMN_SIZE, 0);
            row.add(DocumentsContract.Document.COLUMN_LAST_MODIFIED, System.currentTimeMillis());
        } else {
            String displayName = documentId.contains("/") ? documentId.substring(documentId.lastIndexOf('/') + 1) : documentId;
            row.add(DocumentsContract.Document.COLUMN_DISPLAY_NAME, displayName);
            row.add(DocumentsContract.Document.COLUMN_MIME_TYPE, getMimeType(displayName));
            row.add(DocumentsContract.Document.COLUMN_FLAGS, DocumentsContract.Document.FLAG_SUPPORTS_DELETE | DocumentsContract.Document.FLAG_SUPPORTS_WRITE);
            row.add(DocumentsContract.Document.COLUMN_SIZE, 0);
            row.add(DocumentsContract.Document.COLUMN_LAST_MODIFIED, System.currentTimeMillis());
        }
    }

    private static String getMimeType(String name) {
        int dot = name.lastIndexOf('.');
        if (dot >= 0) {
            String ext = name.substring(dot + 1).toLowerCase();
            String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (mime != null) return mime;
        }
        return "application/octet-stream";
    }
}
