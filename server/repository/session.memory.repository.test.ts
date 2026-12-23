import { SessionMemoryLayer } from "./session.memory.repository"
import { SessionSuite } from "./session.suite.repository"

SessionSuite("memory", SessionMemoryLayer)
