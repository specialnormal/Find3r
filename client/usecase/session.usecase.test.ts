import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { Story } from "effect/ui/testing"

import { ContentMemoryFrom } from "@/client/adapter/content.memory.adapter"
import { SessionRepository, SessionRepositoryLayer } from "@/client/repository/session.repository"
import { LoginLimited } from "@/shared/dto/error.dto"

import { CheckSession, Login, Logout, Session, SessionMessage, SessionPhase } from "./session.usecase"

const password = Redacted.make("open sesame")
const commands = Layer.mergeAll(CheckSession.layer, Login.layer, Logout.layer)
const layer = commands.pipe(Layer.provide(SessionRepositoryLayer), Layer.provide(ContentMemoryFrom("open sesame")))

it.layer(layer, { buildPerTest: true })("the session", (it) => {
  it.effect("asks for the password, refuses a wrong one and opens for the right one", () =>
    Effect.gen(function* () {
      const story = yield* Story.make(Session, {})
      story.resolve(CheckSession, yield* CheckSession.make().effect)
      expect(story.model.phase).toBe(SessionPhase.LOCKED)

      story.send(SessionMessage.Submitted({ password: Redacted.make("wrong") }))
      expect(story.model.busy).toBe(true)
      story.resolve(Login, yield* Login.make({ password: Redacted.make("wrong") }).effect)
      expect(story.model).toMatchObject({ busy: false, problem: "The password is wrong." })

      story.send(SessionMessage.Submitted({ password })).resolve(Login, yield* Login.make({ password }).effect)
      expect(story.model).toMatchObject({ phase: SessionPhase.OPEN, problem: null })

      story.send(SessionMessage.RequestedLogout()).resolve(Logout, yield* Logout.make().effect)
      expect(story.model.phase).toBe(SessionPhase.LOCKED)
    })
  )
})

it.effect("needs no password on loopback", () =>
  Effect.gen(function* () {
    const story = yield* Story.make(Session, {})
    story.resolve(CheckSession, SessionMessage.Checked({ state: { passwordRequired: false, authenticated: false } }))
    expect(story.model.phase).toBe(SessionPhase.OPEN)
  })
)

it.effect("stays open while the server is away, and locks once it says the session is over", () =>
  Effect.gen(function* () {
    const story = yield* Story.make(Session, {})
    story.resolve(CheckSession, SessionMessage.FailedCheck())
    expect(story.model.phase).toBe(SessionPhase.UNREACHABLE)
    story.send(SessionMessage.RequestedCheck())
    expect(story.model.phase).toBe(SessionPhase.CHECKING)
    story.resolve(CheckSession, SessionMessage.Checked({ state: { passwordRequired: true, authenticated: true } }))
    story.send(SessionMessage.RequestedCheck()).resolve(CheckSession, SessionMessage.FailedCheck())
    expect(story.model.phase).toBe(SessionPhase.OPEN)
    story.send(SessionMessage.Expired())
    expect(story.model).toMatchObject({ phase: SessionPhase.LOCKED, problem: expect.stringContaining("has ended") })
  })
)

it.effect("says how long to wait after too many attempts", () =>
  Effect.gen(function* () {
    const message = yield* Login.make({ password }).effect
    expect(message).toMatchObject({ text: "Too many attempts. Try again in 3 seconds." })
  }).pipe(
    Effect.provide(
      Login.layer.pipe(
        Layer.provide(
          Layer.succeed(SessionRepository, {
            state: Effect.never,
            logout: Effect.void,
            objectUrl: () => "",
            login: () => Effect.fail(new LoginLimited({ retryAfterMillis: 2_100 }))
          })
        )
      )
    )
  )
)
