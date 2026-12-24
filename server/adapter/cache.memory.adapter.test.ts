import { CacheMemoryLayer } from "./cache.memory.adapter"
import { CacheSuite } from "./cache.suite.adapter"

CacheSuite("memory", CacheMemoryLayer)
