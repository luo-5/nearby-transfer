package io.github.nearbytransfer.android;

import io.github.nearbytransfer.android.library.WebDavClient;
import io.github.nearbytransfer.android.provider.NearbyDocumentsProvider;

import org.junit.Test;

import java.io.FileNotFoundException;
import java.lang.reflect.Method;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

public class SecurityHardeningTest {
    @Test
    public void safeFilenameBlocksDotAndDoubleDot() {
        assertEquals("file", HttpTransferServer.safeFilename("."));
        assertEquals("file", HttpTransferServer.safeFilename(".."));
        assertEquals("file", HttpTransferServer.safeFilename("..."));
        assertEquals("file", HttpTransferServer.safeFilename("   "));
        assertEquals("report.pdf", HttpTransferServer.safeFilename("../../report.pdf"));
    }

    @Test
    public void webDavValidateSameOriginBlocksUserinfoAndTraversal() throws Exception {
        Method validate = WebDavClient.class.getDeclaredMethod(
            "validateSameOriginUrl", String.class, int.class, String.class
        );
        validate.setAccessible(true);

        Object valid = validate.invoke(null, "192.168.1.10", 56578, "/webdav/default-share/dir/a.txt");
        assertTrue(valid.toString().startsWith("https://192.168.1.10:56578/webdav/"));

        String[] badPaths = new String[] {
            "@evil.com/steal",
            "/webdav/@evil.com/steal",
            "//evil.com/steal",
            "/webdav/default-share/../secret",
            "/webdav/default-share/%2e%2e/secret",
            "/webdav/default-share/a\\b",
            "/webdav/default-share/a b",
            "https://evil.com/steal"
        };
        for (String bad : badPaths) {
            try {
                validate.invoke(null, "192.168.1.10", 56578, bad);
                fail("Expected rejection for: " + bad);
            } catch (java.lang.reflect.InvocationTargetException expected) {
                assertTrue(expected.getCause() instanceof IllegalArgumentException);
            }
        }
    }

    @Test
    public void documentsProviderRejectsTraversalDocumentIds() throws Exception {
        Method validate = NearbyDocumentsProvider.class.getDeclaredMethod("validateDocumentId", String.class);
        validate.setAccessible(true);

        assertEquals("folder/file.txt", validate.invoke(null, "folder/file.txt"));
        String[] badIds = new String[] { "", "root", ".", "..", "../secret", "a/../b", "/etc/passwd", "a\\b", "a\nb" };
        for (String bad : badIds) {
            try {
                validate.invoke(null, bad);
                fail("Expected FileNotFoundException for: " + bad);
            } catch (java.lang.reflect.InvocationTargetException expected) {
                assertTrue(expected.getCause() instanceof FileNotFoundException);
            }
        }
    }
}
