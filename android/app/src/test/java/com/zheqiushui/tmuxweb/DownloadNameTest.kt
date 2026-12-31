package com.zheqiushui.tmuxweb

import org.junit.Assert.assertEquals
import org.junit.Test

class DownloadNameTest {
  @Test fun utf8Name() {
    assertEquals("说明 文档+1.md", dispositionName("attachment; filename*=UTF-8''%E8%AF%B4%E6%98%8E%20%E6%96%87%E6%A1%A3+1.md"))
    assertEquals("说明.md", dispositionName("attachment; filename=\"x.md\"; filename*=UTF-8''%E8%AF%B4%E6%98%8E.md"))
  }

  @Test fun plainName() {
    assertEquals("a b.txt", dispositionName("attachment; filename=\"a b.txt\""))
    assertEquals("a.txt", dispositionName("attachment; filename=a.txt; size=3"))
    assertEquals(null, dispositionName("attachment"))
    assertEquals(null, dispositionName(null))
  }

  @Test fun staysInTheFolder() {
    assertEquals("_.._x", dispositionName("attachment; filename*=UTF-8''..%2F..%2Fx"))
    assertEquals(null, safeName(".."))
  }
}
