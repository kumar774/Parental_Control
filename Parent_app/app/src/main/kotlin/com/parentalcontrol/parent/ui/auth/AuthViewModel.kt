package com.parentalcontrol.parent.ui.auth

import androidx.lifecycle.viewModelScope
import com.parentalcontrol.core.database.ParentalDatabase
import com.parentalcontrol.core.database.repository.LocalAuthRepository
import com.parentalcontrol.core.database.repository.LocalChildDeviceRepository
import com.parentalcontrol.core.model.auth.ParentAccount
import com.parentalcontrol.core.model.auth.ParentPasswordPolicy
import com.parentalcontrol.core.model.device.PairingCode
import com.parentalcontrol.core.model.repository.IAuthRepository
import com.parentalcontrol.core.model.repository.IChildDeviceRepository
import com.parentalcontrol.core.model.usecase.AuthenticateParentUseCase
import com.parentalcontrol.core.model.usecase.GeneratePairingCodeUseCase
import com.parentalcontrol.core.model.usecase.VerifyEmailOtpUseCase
import com.parentalcontrol.core.network.rest.FastifyRestClient
import com.parentalcontrol.core.network.rest.RateLimitExceededException
import com.parentalcontrol.core.network.rest.RecoveryHttpException
import com.parentalcontrol.core.network.rest.UnverifiedEmailException
import com.parentalcontrol.core.network.rest.AccountSuspendedException
import com.parentalcontrol.parent.ui.base.BaseMviViewModel
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

data class AuthUiState(
    val isLoading: Boolean = false,
    val isResendingOtp: Boolean = false,
    val currentAccount: ParentAccount? = null,
    val pairingCode: PairingCode? = null,
    val isOtpSent: Boolean = false,
    val errorMessage: String? = null,
    val isEmailServiceUnavailable: Boolean = false,
    val statusMessage: String? = null,
    val isPasswordResetSuccess: Boolean = false,
    val isResetOtpVerified: Boolean = false,
    val rateLimitRemaining: Int? = null,
    val rateLimitTotal: Int? = null,
    val rateLimitCooldownSeconds: Int = 0,
    val cooldownCategory: String? = null,
    val terminalLock: Boolean = false,
    val retryAtEpochMs: Long = 0L,
    val serverOffsetMs: Long = 0L,
    val resendCooldownSeconds: Int = 0,
    val verifyOtpCooldownSeconds: Int = 0
)

sealed interface AuthUiIntent {
    data class EmailInputChanged(val email: String) : AuthUiIntent
    data class Login(val email: String, val password: String) : AuthUiIntent
    data class Register(val email: String, val password: String, val fullName: String) : AuthUiIntent
    data class VerifyOtp(val email: String, val otpCode: String) : AuthUiIntent
    data class ResendVerification(val email: String) : AuthUiIntent
    data class RequestPasswordReset(val email: String) : AuthUiIntent
    data class VerifyResetOtp(val email: String, val otpCode: String) : AuthUiIntent
    data class ResetPassword(val email: String, val otpCode: String, val newPassword: String) : AuthUiIntent
    data object BackToEmailStep : AuthUiIntent
    data object ResetOtpVerificationState : AuthUiIntent
    data object GenerateQrPairing : AuthUiIntent
    data object Logout : AuthUiIntent
    data object ClearError : AuthUiIntent
}

sealed interface AuthUiEffect {
    data class ShowToast(val message: String, val isSuccess: Boolean = true) : AuthUiEffect
    data object NavigateToDashboard : AuthUiEffect
    data object NavigateToLogin : AuthUiEffect
    data object NavigateToEmailVerification : AuthUiEffect
    data object NavigateToPairing : AuthUiEffect
    data object PasswordResetComplete : AuthUiEffect
}

private val EMAIL_PATTERN = "^[A-Za-z0-9+_.-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}\$".toRegex()

// Holds only the credentials for the current email flow, never saved to disk or a Bundle.
class EmailSignInContinuation {
    private class Attempt(val email: String, val password: String, val startedAtNanos: Long)
    private var attempt: Attempt? = null

    internal fun start(email: String, password: String) {
        attempt = Attempt(email, password, System.nanoTime())
    }

    internal fun takePassword(email: String): String? {
        val current = attempt
        clear()
        return current?.takeIf {
            it.email == email && System.nanoTime() - it.startedAtNanos < 15 * 60 * 1_000_000_000L
        }?.password
    }

    fun clear() {
        attempt = null
    }
}

object ForgotPasswordSession {
    var activeEmail: String? = null
    var otpSentAtMs: Long = 0L
    var isOtpVerified: Boolean = false

    fun isActive(): Boolean =
        !activeEmail.isNullOrBlank() && (System.currentTimeMillis() - otpSentAtMs) < 10 * 60 * 1000L

    fun markSent(email: String) {
        activeEmail = email
        otpSentAtMs = System.currentTimeMillis()
        isOtpVerified = false
    }

    fun clear() {
        activeEmail = null
        otpSentAtMs = 0L
        isOtpVerified = false
    }
}

class AuthViewModel(
    private val authenticateParentUseCase: AuthenticateParentUseCase,
    private val verifyEmailOtpUseCase: VerifyEmailOtpUseCase,
    private val generatePairingCodeUseCase: GeneratePairingCodeUseCase,
    private val authRepository: IAuthRepository? = null,
    private val emailContinuation: EmailSignInContinuation = EmailSignInContinuation()
) : BaseMviViewModel<AuthUiState, AuthUiIntent, AuthUiEffect>(AuthUiState()) {

    private var rateLimitTimerJob: Job? = null
    private var resendTimerJob: Job? = null
    private var verifyOtpTimerJob: Job? = null
    private var lastOtpEmail: String? = null
    private var activeResetGrant: String? = null
    private var activeResetGrantEmail: String? = null
    private var activeResetGrantDeadlineMonoMs: Long = 0L
    private var recoveryRequestSeq: Long = 0L

    private fun clearResetGrant() {
        activeResetGrant = null
        activeResetGrantEmail = null
        activeResetGrantDeadlineMonoMs = 0L
        recoveryRequestSeq += 1L
    }

    private data class CooldownEntry(
        val monotonicDeadlineMs: Long,
        val terminalLock: Boolean = false,
        val category: String? = null,
        val retryAtEpochMs: Long = 0L,
        val serverOffsetMs: Long = 0L,
        val limit: Int? = null,
        val errorMessage: String? = null
    )

    private val cooldownEntries = mutableMapOf<String, CooldownEntry>()

    private fun monotonicNowMs(): Long = try {
        android.os.SystemClock.elapsedRealtime()
    } catch (_: Throwable) {
        System.nanoTime() / 1_000_000L
    }

    private fun resolveCooldownKey(email: String?, category: String?): String {
        val cat = category?.lowercase()
        if (cat == "installation" || cat == "network" || email.isNullOrBlank()) {
            return "global"
        }
        return "acct:${email.trim().lowercase()}"
    }

    private fun launchCooldownTicker(
        monotonicDeadlineMs: Long,
        limit: Int?,
        retryAtEpochMs: Long,
        serverOffsetMs: Long,
        cooldownCategory: String?
    ) {
        rateLimitTimerJob?.cancel()
        val initialRemaining = kotlin.math.max(
            0,
            ((monotonicDeadlineMs - monotonicNowMs() + 999L) / 1000L).toInt()
        )
        updateState {
            copy(
                rateLimitCooldownSeconds = initialRemaining,
                rateLimitRemaining = 0,
                rateLimitTotal = limit ?: rateLimitTotal,
                retryAtEpochMs = retryAtEpochMs,
                serverOffsetMs = serverOffsetMs,
                cooldownCategory = cooldownCategory,
                terminalLock = false
            )
        }
        rateLimitTimerJob = viewModelScope.launch {
            var fallbackRemaining = initialRemaining
            while (true) {
                val monoRem = kotlin.math.max(
                    0,
                    ((monotonicDeadlineMs - monotonicNowMs() + 999L) / 1000L).toInt()
                )
                val rem = kotlin.math.min(monoRem, fallbackRemaining)
                updateState { copy(rateLimitCooldownSeconds = rem) }
                if (rem <= 0) break
                delay(1000L)
                fallbackRemaining -= 1
            }
        }
    }

    private fun startRateLimitCooldown(
        seconds: Int,
        limit: Int? = null,
        retryAtEpochMs: Long = 0L,
        serverOffsetMs: Long = 0L,
        cooldownCategory: String? = null,
        email: String? = null,
        errorMessage: String? = null
    ) {
        if (seconds <= 0 && retryAtEpochMs <= 0L) return
        val resolvedRetryAt = if (retryAtEpochMs > 0L) {
            retryAtEpochMs
        } else {
            System.currentTimeMillis() + serverOffsetMs + seconds * 1000L
        }
        val durationMs = if (seconds > 0) {
            seconds * 1000L
        } else {
            kotlin.math.max(0L, resolvedRetryAt - (System.currentTimeMillis() + serverOffsetMs))
        }
        val monotonicDeadlineMs = monotonicNowMs() + durationMs
        val key = resolveCooldownKey(email, cooldownCategory)
        cooldownEntries[key] = CooldownEntry(
            monotonicDeadlineMs = monotonicDeadlineMs,
            terminalLock = false,
            category = cooldownCategory,
            retryAtEpochMs = resolvedRetryAt,
            serverOffsetMs = serverOffsetMs,
            limit = limit,
            errorMessage = errorMessage
        )
        launchCooldownTicker(
            monotonicDeadlineMs = monotonicDeadlineMs,
            limit = limit,
            retryAtEpochMs = resolvedRetryAt,
            serverOffsetMs = serverOffsetMs,
            cooldownCategory = cooldownCategory
        )
    }

    private fun handleEmailInputChanged(email: String) {
        val nowMono = monotonicNowMs()
        val globalEntry = cooldownEntries["global"]?.takeIf { !it.terminalLock && it.monotonicDeadlineMs > nowMono }
        if (globalEntry != null) {
            launchCooldownTicker(
                monotonicDeadlineMs = globalEntry.monotonicDeadlineMs,
                limit = globalEntry.limit,
                retryAtEpochMs = globalEntry.retryAtEpochMs,
                serverOffsetMs = globalEntry.serverOffsetMs,
                cooldownCategory = globalEntry.category
            )
            return
        }
        val normalized = email.trim().lowercase()
        if (lastOtpEmail != null && lastOtpEmail != normalized) {
            clearResetGrant()
        }
        val acctEntry = if (normalized.isNotEmpty()) cooldownEntries["acct:$normalized"] else null
        if (acctEntry != null && acctEntry.terminalLock) {
            rateLimitTimerJob?.cancel()
            updateState {
                copy(
                    terminalLock = true,
                    cooldownCategory = acctEntry.category,
                    rateLimitCooldownSeconds = 0,
                    retryAtEpochMs = 0L
                )
            }
            return
        }
        if (acctEntry != null && acctEntry.monotonicDeadlineMs > nowMono) {
            launchCooldownTicker(
                monotonicDeadlineMs = acctEntry.monotonicDeadlineMs,
                limit = acctEntry.limit,
                retryAtEpochMs = acctEntry.retryAtEpochMs,
                serverOffsetMs = acctEntry.serverOffsetMs,
                cooldownCategory = acctEntry.category
            )
            return
        }
        // Switched to an email with no active cooldown or lock
        rateLimitTimerJob?.cancel()
        if (uiState.value.rateLimitCooldownSeconds > 0 || uiState.value.terminalLock) {
            updateState {
                copy(
                    rateLimitCooldownSeconds = 0,
                    terminalLock = false,
                    cooldownCategory = null,
                    retryAtEpochMs = 0L
                )
            }
        }
    }

    private fun startResendCooldown(seconds: Int) {
        if (seconds <= 0) return
        resendTimerJob?.cancel()
        val deadlineMs = monotonicNowMs() + seconds * 1000L
        updateState { copy(resendCooldownSeconds = seconds) }
        resendTimerJob = viewModelScope.launch {
            var fallbackRemaining = seconds
            while (true) {
                val monoRem = kotlin.math.max(0, ((deadlineMs - monotonicNowMs() + 999L) / 1000L).toInt())
                val remaining = kotlin.math.min(monoRem, fallbackRemaining)
                updateState { copy(resendCooldownSeconds = remaining) }
                if (remaining <= 0) break
                delay(1000L)
                fallbackRemaining -= 1
            }
        }
    }

    private fun startVerifyOtpCooldown(seconds: Int) {
        if (seconds <= 0) return
        verifyOtpTimerJob?.cancel()
        val deadlineMs = monotonicNowMs() + seconds * 1000L
        updateState { copy(verifyOtpCooldownSeconds = seconds) }
        verifyOtpTimerJob = viewModelScope.launch {
            var fallbackRemaining = seconds
            while (true) {
                val monoRem = kotlin.math.max(0, ((deadlineMs - monotonicNowMs() + 999L) / 1000L).toInt())
                val remaining = kotlin.math.min(monoRem, fallbackRemaining)
                updateState { copy(verifyOtpCooldownSeconds = remaining) }
                if (remaining <= 0) break
                delay(1000L)
                fallbackRemaining -= 1
            }
        }
    }

    private fun syncRateLimitFromClient() {
        val rl = FastifyRestClient.shared.lastAuthRateLimit ?: return
        updateState { copy(rateLimitRemaining = rl.remaining, rateLimitTotal = rl.limit) }
    }

    override fun handleIntent(intent: AuthUiIntent) {
        when (intent) {
            is AuthUiIntent.EmailInputChanged -> handleEmailInputChanged(intent.email)
            is AuthUiIntent.Login -> login(intent.email, intent.password)
            is AuthUiIntent.Register -> register(intent.email, intent.password, intent.fullName)
            is AuthUiIntent.VerifyOtp -> verifyOtp(intent.email, intent.otpCode)
            is AuthUiIntent.ResendVerification -> resendVerification(intent.email)
            is AuthUiIntent.RequestPasswordReset -> requestPasswordReset(intent.email)
            is AuthUiIntent.VerifyResetOtp -> verifyResetOtp(intent.email, intent.otpCode)
            is AuthUiIntent.ResetPassword -> resetPassword(intent.email, intent.otpCode, intent.newPassword)
            AuthUiIntent.BackToEmailStep -> {
                clearResetGrant()
                updateState {
                    copy(
                        isOtpSent = false,
                        isResetOtpVerified = false,
                        statusMessage = null,
                        errorMessage = null
                    )
                }
            }
            AuthUiIntent.ResetOtpVerificationState -> {
                clearResetGrant()
                updateState { copy(isResetOtpVerified = false, errorMessage = null) }
            }
            is AuthUiIntent.GenerateQrPairing -> generatePairing()
            is AuthUiIntent.Logout -> logout()
            is AuthUiIntent.ClearError -> updateState { copy(errorMessage = null) }
        }
    }

    private fun login(email: String, password: String) {
        if (uiState.value.isLoading) return
        emailContinuation.clear()
        val trimmedEmail = email.trim()
        val normalizedEmail = trimmedEmail.lowercase()

        if (trimmedEmail.isEmpty()) {
            updateState { copy(errorMessage = "Please enter your parent email address") }
            return
        }
        if (!EMAIL_PATTERN.matches(trimmedEmail)) {
            updateState { copy(errorMessage = "Please enter a valid email address (e.g. name@domain.com)") }
            return
        }
        if (password.isEmpty()) {
            updateState { copy(errorMessage = "Please enter your password") }
            return
        }

        updateState { copy(isLoading = true, errorMessage = null) }
        viewModelScope.launch {
            val result = authenticateParentUseCase.login(normalizedEmail, password)
            result.onSuccess { account ->
                rateLimitTimerJob?.cancel()
                cooldownEntries.remove("acct:$normalizedEmail")
                if (account.requiresEmailVerification) {
                    emailContinuation.start(normalizedEmail, password)
                    updateState {
                        copy(
                            isLoading = false,
                            currentAccount = account,
                            terminalLock = false,
                            cooldownCategory = null,
                            rateLimitCooldownSeconds = 0,
                            retryAtEpochMs = 0L
                        )
                    }
                    sendEffect(AuthUiEffect.NavigateToEmailVerification)
                } else {
                    updateState {
                        copy(
                            isLoading = false,
                            currentAccount = account,
                            terminalLock = false,
                            cooldownCategory = null,
                            rateLimitCooldownSeconds = 0,
                            retryAtEpochMs = 0L
                        )
                    }
                    sendEffect(AuthUiEffect.ShowToast("Welcome back, ${account.fullName}!"))
                    sendEffect(AuthUiEffect.NavigateToDashboard)
                }
            }.onFailure { err ->
                val errorMsg = err.message ?: "Authentication failed. Please check credentials."
                if (err is RateLimitExceededException) {
                    if (err.terminalLock) {
                        rateLimitTimerJob?.cancel()
                        cooldownEntries[resolveCooldownKey(normalizedEmail, err.cooldownCategory)] = CooldownEntry(
                            monotonicDeadlineMs = Long.MAX_VALUE,
                            terminalLock = true,
                            category = err.cooldownCategory,
                            errorMessage = errorMsg
                        )
                        updateState {
                            copy(
                                isLoading = false,
                                terminalLock = true,
                                cooldownCategory = err.cooldownCategory,
                                rateLimitCooldownSeconds = 0,
                                retryAtEpochMs = 0L,
                                errorMessage = errorMsg
                            )
                        }
                    } else {
                        val offsetMs = err.serverTimeEpochMs?.let { it - System.currentTimeMillis() } ?: 0L
                        val retryAtMs = err.retryAtEpochMs ?: (System.currentTimeMillis() + offsetMs + err.retryAfterSeconds * 1000L)
                        startRateLimitCooldown(
                            seconds = err.retryAfterSeconds.toInt(),
                            limit = err.limit,
                            retryAtEpochMs = retryAtMs,
                            serverOffsetMs = offsetMs,
                            cooldownCategory = err.cooldownCategory,
                            email = normalizedEmail,
                            errorMessage = errorMsg
                        )
                        updateState { copy(isLoading = false, errorMessage = errorMsg) }
                    }
                    sendEffect(AuthUiEffect.ShowToast(errorMsg, isSuccess = false))
                } else if (err is UnverifiedEmailException || errorMsg.contains("EMAIL_NOT_VERIFIED")) {
                    if (err is UnverifiedEmailException) emailContinuation.start(normalizedEmail, password)
                    updateState { copy(isLoading = false, errorMessage = null) }
                    sendEffect(AuthUiEffect.ShowToast(errorMsg, isSuccess = false))
                    sendEffect(AuthUiEffect.NavigateToEmailVerification)
                } else if (err is AccountSuspendedException || errorMsg.contains("ACCOUNT_SUSPENDED")) {
                    updateState { copy(isLoading = false, errorMessage = errorMsg) }
                    sendEffect(AuthUiEffect.ShowToast(errorMsg, isSuccess = false))
                } else {
                    updateState { copy(isLoading = false, errorMessage = errorMsg) }
                    sendEffect(AuthUiEffect.ShowToast(errorMsg, isSuccess = false))
                }
            }
        }
    }

    private fun register(email: String, password: String, fullName: String) {
        if (uiState.value.isLoading) return
        emailContinuation.clear()
        val trimmedName = fullName.trim()
        val trimmedEmail = email.trim()
        val normalizedEmail = trimmedEmail.lowercase()

        if (trimmedName.isEmpty()) {
            updateState { copy(errorMessage = "Please enter your full name") }
            return
        }
        if (trimmedEmail.isEmpty() || !EMAIL_PATTERN.matches(trimmedEmail)) {
            updateState { copy(errorMessage = "Please enter a valid email address (e.g. name@domain.com)") }
            return
        }
        val passwordValidation = ParentPasswordPolicy.validate(password)
        if (!passwordValidation.isValid) {
            updateState { copy(errorMessage = passwordValidation.errorMessage) }
            return
        }

        updateState { copy(isLoading = true, errorMessage = null) }
        viewModelScope.launch {
            val result = authenticateParentUseCase.register(normalizedEmail, password, trimmedName)
            result.onSuccess { account ->
                if (!account.requiresEmailVerification) {
                    updateState { copy(isLoading = false, currentAccount = account) }
                    sendEffect(AuthUiEffect.NavigateToDashboard)
                    return@onSuccess
                }
                emailContinuation.start(normalizedEmail, password)
                val emailFailed = account.isEmailDeliveryFailed
                if (!emailFailed) {
                    startResendCooldown(60)
                }
                updateState {
                    copy(
                        isLoading = false,
                        currentAccount = account,
                        isOtpSent = !emailFailed,
                        errorMessage = if (emailFailed) "Registration successful, but verification email could not be delivered right now. You can skip for now or use Resend Code." else null
                    )
                }
                if (emailFailed) {
                    sendEffect(AuthUiEffect.ShowToast("Account created, but verification email could not be sent yet.", isSuccess = false))
                } else {
                    sendEffect(AuthUiEffect.ShowToast("Account created successfully! Please verify your email."))
                }
                sendEffect(AuthUiEffect.NavigateToEmailVerification)
            }.onFailure { err ->
                if (err is RateLimitExceededException) {
                    val secs = err.retryAfterSeconds.toInt().coerceAtLeast(1)
                    val serverOffset = err.serverTimeEpochMs?.let { it - System.currentTimeMillis() } ?: 0L
                    startRateLimitCooldown(
                        seconds = secs,
                        limit = err.limit,
                        retryAtEpochMs = err.retryAtEpochMs ?: 0L,
                        serverOffsetMs = serverOffset,
                        cooldownCategory = err.cooldownCategory ?: "account",
                        email = normalizedEmail,
                        errorMessage = err.message
                    )
                    updateState { copy(isLoading = false, errorMessage = err.message) }
                    sendEffect(AuthUiEffect.ShowToast(err.message, isSuccess = false))
                    return@onFailure
                }
                if (err is RecoveryHttpException && err.statusCode == 503) {
                    val secs = (err.retryAfterSeconds ?: 5L).toInt().coerceAtLeast(1)
                    startRateLimitCooldown(
                        seconds = secs,
                        cooldownCategory = err.cooldownCategory ?: "capacity",
                        email = normalizedEmail,
                        errorMessage = err.message
                    )
                    updateState { copy(isLoading = false, errorMessage = err.message) }
                    sendEffect(AuthUiEffect.ShowToast(err.message, isSuccess = false))
                    return@onFailure
                }
                val errorMsg = err.message ?: "Registration failed. Please check details."
                updateState { copy(isLoading = false, errorMessage = errorMsg) }
                sendEffect(AuthUiEffect.ShowToast(errorMsg, isSuccess = false))
            }
        }
    }

    private fun requestPasswordReset(email: String) {
        val trimmedEmail = email.trim()
        val normalizedEmail = trimmedEmail.lowercase()
        if (lastOtpEmail != null && lastOtpEmail != normalizedEmail) {
            clearResetGrant()
            rateLimitTimerJob?.cancel()
            resendTimerJob?.cancel()
            verifyOtpTimerJob?.cancel()
            updateState {
                copy(
                    rateLimitRemaining = null,
                    rateLimitTotal = null,
                    rateLimitCooldownSeconds = 0,
                    resendCooldownSeconds = 0,
                    verifyOtpCooldownSeconds = 0,
                    isOtpSent = false,
                    isResetOtpVerified = false,
                    statusMessage = null
                )
            }
        }
        lastOtpEmail = normalizedEmail
        if (uiState.value.rateLimitCooldownSeconds > 0) return

        if (trimmedEmail.isEmpty()) {
            updateState { copy(errorMessage = "Please enter your registered parent email address") }
            return
        }
        if (!EMAIL_PATTERN.matches(trimmedEmail)) {
            updateState { copy(errorMessage = "Please enter a valid email address (e.g. name@domain.com)") }
            return
        }

        val reqSeq = ++recoveryRequestSeq
        updateState {
            copy(
                isLoading = true,
                isOtpSent = false,
                isResetOtpVerified = false,
                statusMessage = null,
                errorMessage = null,
                isEmailServiceUnavailable = false
            )
        }
        viewModelScope.launch {
            if (authRepository != null) {
                val result = authRepository.sendPasswordReset(normalizedEmail)
                if (reqSeq != recoveryRequestSeq) return@launch
                result.onSuccess {
                    ForgotPasswordSession.markSent(trimmedEmail)
                    startResendCooldown(60)
                    updateState {
                        copy(
                            isLoading = false,
                            isOtpSent = true,
                            isResetOtpVerified = false,
                            statusMessage = "If an eligible guardian account exists for this email address, a verification code will be sent."
                        )
                    }
                    syncRateLimitFromClient()
                    sendEffect(AuthUiEffect.ShowToast("If an eligible guardian account exists for this email address, a verification code will be sent."))
                }.onFailure { err ->
                    handleForgotPasswordFailure(err, normalizedEmail)
                }
            } else {
                val result = FastifyRestClient.shared.requestPasswordResetDetailed(normalizedEmail)
                if (reqSeq != recoveryRequestSeq) return@launch
                result.onSuccess { dto ->
                    ForgotPasswordSession.markSent(trimmedEmail)
                    startResendCooldown(dto.resendCooldownSeconds)
                    updateState {
                        copy(
                            isLoading = false,
                            isOtpSent = true,
                            isResetOtpVerified = false,
                            statusMessage = dto.message
                        )
                    }
                    syncRateLimitFromClient()
                    sendEffect(AuthUiEffect.ShowToast(dto.message))
                }.onFailure { err ->
                    handleForgotPasswordFailure(err, normalizedEmail)
                }
            }
        }
    }

    private fun handleForgotPasswordFailure(err: Throwable, normalizedEmail: String) {
        if (err is RateLimitExceededException) {
            val secs = err.retryAfterSeconds.toInt().coerceAtLeast(1)
            val isResendOnly = err.code == "RESEND_COOLDOWN_ACTIVE"
            if (isResendOnly) {
                startResendCooldown(secs)
                updateState {
                    copy(
                        isLoading = false,
                        isOtpSent = true,
                        errorMessage = null,
                        statusMessage = err.message
                    )
                }
            } else {
                val serverOffset = err.serverTimeEpochMs?.let { it - System.currentTimeMillis() } ?: 0L
                startRateLimitCooldown(
                    seconds = secs,
                    limit = err.limit,
                    retryAtEpochMs = err.retryAtEpochMs ?: 0L,
                    serverOffsetMs = serverOffset,
                    cooldownCategory = err.cooldownCategory ?: "account",
                    email = normalizedEmail,
                    errorMessage = err.message
                )
                updateState { copy(isLoading = false, errorMessage = err.message) }
            }
            return
        }
        if (err is RecoveryHttpException) {
            if (err.statusCode == 503) {
                val secs = (err.retryAfterSeconds ?: 5L).toInt().coerceAtLeast(1)
                startRateLimitCooldown(
                    seconds = secs,
                    cooldownCategory = err.cooldownCategory ?: "capacity",
                    email = normalizedEmail,
                    errorMessage = err.message
                )
                updateState { copy(isLoading = false, errorMessage = err.message, isEmailServiceUnavailable = false) }
                return
            }
            if (err.statusCode == 403) {
                updateState { copy(isLoading = false, errorMessage = err.message, isEmailServiceUnavailable = false) }
                sendEffect(AuthUiEffect.ShowToast(err.message, isSuccess = false))
                return
            }
        }
        if (err.message?.contains("Unable to connect to guardian servers", ignoreCase = true) != true) {
            syncRateLimitFromClient()
        }
        val msg = err.message ?: ""
        val isUnavailable = msg.contains("501") ||
            msg.contains("not implemented", ignoreCase = true) ||
            msg.contains("not configured", ignoreCase = true) ||
            msg.contains("unavailable", ignoreCase = true) ||
            msg.contains("SMTP", ignoreCase = true)
        updateState {
            copy(
                isLoading = false,
                errorMessage = if (isUnavailable) {
                    "Email delivery is currently not configured on this server. Please contact your administrator or log in with your account password."
                } else {
                    err.message ?: "Unable to send reset code. Please check your email."
                },
                isEmailServiceUnavailable = isUnavailable
            )
        }
        sendEffect(
            AuthUiEffect.ShowToast(
                if (isUnavailable) "Email delivery service unavailable" else (err.message ?: "Failed to send reset code"),
                isSuccess = false
            )
        )
    }

    private fun verifyResetOtp(email: String, otpCode: String) {
        if (uiState.value.verifyOtpCooldownSeconds > 0 || uiState.value.isLoading) return
        val trimmedCode = otpCode.trim()
        if (trimmedCode.length != 6) {
            updateState { copy(errorMessage = "Please enter the 6-digit verification code") }
            return
        }
        val normalizedEmail = email.trim().lowercase()
        val reqSeq = ++recoveryRequestSeq
        updateState { copy(isLoading = true, errorMessage = null) }
        viewModelScope.launch {
            val result = FastifyRestClient.shared.verifyResetOtp(normalizedEmail, trimmedCode)
            if (reqSeq != recoveryRequestSeq) return@launch
            result.onSuccess { dto ->
                val grant = dto.resetToken?.takeIf { Regex("^[0-9a-fA-F]{64}$").matches(it) }
                if (grant == null) {
                    clearResetGrant()
                    updateState {
                        copy(
                            isLoading = false,
                            isResetOtpVerified = false,
                            errorMessage = "Invalid reset authorization received from server."
                        )
                    }
                    return@launch
                }
                val grantDurationMs = run {
                    val expMs = dto.resetTokenExpiresAt?.let {
                        try { java.time.Instant.parse(it).toEpochMilli() } catch (_: Exception) { null }
                    }
                    val srvMs = dto.serverTime?.let {
                        try { java.time.Instant.parse(it).toEpochMilli() } catch (_: Exception) { null }
                    } ?: System.currentTimeMillis()
                    if (expMs != null && expMs > srvMs) expMs - srvMs else 10 * 60 * 1000L
                }
                activeResetGrant = grant
                activeResetGrantEmail = normalizedEmail
                activeResetGrantDeadlineMonoMs = monotonicNowMs() + grantDurationMs
                updateState {
                    copy(
                        isLoading = false,
                        isResetOtpVerified = true,
                        errorMessage = null,
                        statusMessage = "Code verified. Please set your new password."
                    )
                }
            }.onFailure { err ->
                clearResetGrant()
                if (err is RateLimitExceededException) {
                    startVerifyOtpCooldown(err.retryAfterSeconds.toInt().coerceAtLeast(1))
                    updateState { copy(isLoading = false, errorMessage = err.message) }
                    return@launch
                }
                updateState {
                    copy(
                        isLoading = false,
                        errorMessage = err.message ?: "Invalid or expired verification code."
                    )
                }
            }
        }
    }

    private fun resetPassword(email: String, otpCode: String, newPassword: String) {
        val trimmedCode = otpCode.trim()
        val normalizedEmail = email.trim().lowercase()
        val grant = activeResetGrant?.takeIf {
            activeResetGrantEmail == normalizedEmail && monotonicNowMs() < activeResetGrantDeadlineMonoMs
        }
        if (authRepository == null && grant == null) {
            updateState { copy(isResetOtpVerified = false, errorMessage = "Please verify your 6-digit verification code first") }
            return
        }
        if (authRepository != null && grant == null && trimmedCode.length != 6) {
            updateState { copy(errorMessage = "Please verify your 6-digit verification code first") }
            return
        }
        val passwordValidation = ParentPasswordPolicy.validate(newPassword)
        if (!passwordValidation.isValid) {
            updateState { copy(errorMessage = passwordValidation.errorMessage) }
            return
        }

        val reqSeq = recoveryRequestSeq
        updateState { copy(isLoading = true, errorMessage = null) }
        viewModelScope.launch {
            val result = if (authRepository != null) {
                authRepository.resetPassword(normalizedEmail, trimmedCode, newPassword)
            } else {
                FastifyRestClient.shared.resetPassword(
                    email = normalizedEmail,
                    otpCode = "",
                    newPassword = newPassword,
                    resetToken = grant
                )
            }
            if (reqSeq != recoveryRequestSeq) return@launch
            result.onSuccess { msg ->
                clearResetGrant()
                ForgotPasswordSession.clear()
                cooldownEntries.remove("acct:$normalizedEmail")
                updateState {
                    copy(
                        isLoading = false,
                        isPasswordResetSuccess = true,
                        terminalLock = false,
                        rateLimitCooldownSeconds = 0,
                        cooldownCategory = null,
                        statusMessage = msg
                    )
                }
                sendEffect(AuthUiEffect.ShowToast("Password reset successful!"))
                sendEffect(AuthUiEffect.PasswordResetComplete)
            }.onFailure { err ->
                if (err is RateLimitExceededException) {
                    val secs = err.retryAfterSeconds.toInt().coerceAtLeast(1)
                    val serverOffset = err.serverTimeEpochMs?.let { it - System.currentTimeMillis() } ?: 0L
                    startRateLimitCooldown(
                        seconds = secs,
                        limit = err.limit,
                        retryAtEpochMs = err.retryAtEpochMs ?: 0L,
                        serverOffsetMs = serverOffset,
                        cooldownCategory = err.cooldownCategory ?: "account",
                        email = normalizedEmail,
                        errorMessage = err.message
                    )
                    updateState { copy(isLoading = false, errorMessage = err.message) }
                    return@launch
                }
                val isGrantInvalid = (err is RecoveryHttpException && (err.statusCode == 401 || err.code == "INVALID_RESET_GRANT")) ||
                    (err.message ?: "").let {
                        it.contains("reset authorization", ignoreCase = true) || it.contains("expired", ignoreCase = true)
                    }
                if (isGrantInvalid) {
                    clearResetGrant()
                    updateState { copy(isResetOtpVerified = false) }
                }
                val msg = err.message ?: ""
                val isUnavailable = msg.contains("501") ||
                    msg.contains("not implemented", ignoreCase = true) ||
                    msg.contains("not configured", ignoreCase = true) ||
                    msg.contains("unavailable", ignoreCase = true)
                updateState {
                    copy(
                        isLoading = false,
                        errorMessage = if (isUnavailable) {
                            "Password reset is currently unavailable on this server."
                        } else {
                            err.message ?: "Failed to reset password. Please check your verification code."
                        },
                        isEmailServiceUnavailable = isUnavailable
                    )
                }
                sendEffect(AuthUiEffect.ShowToast(err.message ?: "Failed to reset password", isSuccess = false))
            }
        }
    }

    private fun verifyOtp(email: String, otpCode: String) {
        if (uiState.value.isLoading) return
        val trimmedCode = otpCode.trim()
        if (trimmedCode.length != 6) {
            updateState { copy(errorMessage = "Please enter the 6-digit verification code") }
            return
        }

        updateState { copy(isLoading = true, errorMessage = null) }
        viewModelScope.launch {
            val normalizedEmail = email.trim().lowercase()
            val result = verifyEmailOtpUseCase(normalizedEmail, trimmedCode)
            result.onSuccess {
                val password = emailContinuation.takePassword(normalizedEmail)
                val account = password?.let { authenticateParentUseCase.login(normalizedEmail, it).getOrNull() }
                updateState { copy(isLoading = false, currentAccount = account) }
                sendEffect(if (account != null) AuthUiEffect.NavigateToDashboard else AuthUiEffect.NavigateToLogin)
            }.onFailure { err ->
                if (err is RateLimitExceededException) {
                    val secs = err.retryAfterSeconds.toInt().coerceAtLeast(1)
                    val serverOffset = err.serverTimeEpochMs?.let { it - System.currentTimeMillis() } ?: 0L
                    startRateLimitCooldown(
                        seconds = secs,
                        limit = err.limit,
                        retryAtEpochMs = err.retryAtEpochMs ?: 0L,
                        serverOffsetMs = serverOffset,
                        cooldownCategory = err.cooldownCategory ?: "account",
                        email = normalizedEmail,
                        errorMessage = err.message
                    )
                    updateState { copy(isLoading = false, errorMessage = err.message, isEmailServiceUnavailable = false) }
                    sendEffect(AuthUiEffect.ShowToast(err.message, isSuccess = false))
                    return@launch
                }
                if (err is RecoveryHttpException) {
                    if (err.statusCode == 503) {
                        val secs = (err.retryAfterSeconds ?: 5L).toInt().coerceAtLeast(1)
                        startRateLimitCooldown(
                            seconds = secs,
                            cooldownCategory = err.cooldownCategory ?: "capacity",
                            email = normalizedEmail,
                            errorMessage = err.message
                        )
                    }
                    updateState { copy(isLoading = false, errorMessage = err.message, isEmailServiceUnavailable = false) }
                    sendEffect(AuthUiEffect.ShowToast(err.message, isSuccess = false))
                    return@launch
                }
                val msg = err.message ?: ""
                val isUnavailable = msg.contains("501") ||
                    msg.contains("not implemented", ignoreCase = true) ||
                    msg.contains("not configured", ignoreCase = true) ||
                    msg.contains("unavailable", ignoreCase = true)
                updateState {
                    copy(
                        isLoading = false,
                        errorMessage = if (isUnavailable) {
                            "Email verification is currently not configured on this server."
                        } else {
                            err.message ?: "Invalid or expired OTP code"
                        },
                        isEmailServiceUnavailable = isUnavailable
                    )
                }
                sendEffect(AuthUiEffect.ShowToast(err.message ?: "Invalid OTP code", isSuccess = false))
            }
        }
    }

    private fun resendVerification(email: String) {
        if (uiState.value.rateLimitCooldownSeconds > 0 || uiState.value.resendCooldownSeconds > 0) return
        val trimmedEmail = email.trim()
        val normalizedEmail = trimmedEmail.lowercase()

        if (trimmedEmail.isEmpty() || !EMAIL_PATTERN.matches(trimmedEmail)) {
            updateState { copy(errorMessage = "Please enter a valid email address (e.g. name@domain.com)") }
            return
        }

        updateState { copy(isResendingOtp = true, errorMessage = null) }
        viewModelScope.launch {
            if (authRepository != null) {
                val result = authRepository.resendVerificationOtp(normalizedEmail)
                result.onSuccess { msg ->
                    startResendCooldown(60)
                    updateState {
                        copy(
                            isResendingOtp = false,
                            isOtpSent = true,
                            statusMessage = msg
                        )
                    }
                    syncRateLimitFromClient()
                    sendEffect(AuthUiEffect.ShowToast(msg))
                }.onFailure { err ->
                    handleResendVerificationFailure(err, normalizedEmail)
                }
            } else {
                val result = FastifyRestClient.shared.resendVerificationDetailed(normalizedEmail)
                result.onSuccess { dto ->
                    startResendCooldown(dto.resendCooldownSeconds)
                    updateState {
                        copy(
                            isResendingOtp = false,
                            isOtpSent = true,
                            statusMessage = dto.message
                        )
                    }
                    syncRateLimitFromClient()
                    sendEffect(AuthUiEffect.ShowToast(dto.message))
                }.onFailure { err ->
                    handleResendVerificationFailure(err, normalizedEmail)
                }
            }
        }
    }

    private fun handleResendVerificationFailure(err: Throwable, normalizedEmail: String) {
        if (err is RateLimitExceededException) {
            val secs = err.retryAfterSeconds.toInt().coerceAtLeast(1)
            if (err.code == "RESEND_COOLDOWN_ACTIVE") {
                startResendCooldown(secs)
                updateState { copy(isResendingOtp = false, isOtpSent = true, errorMessage = null, statusMessage = err.message) }
            } else {
                val serverOffset = err.serverTimeEpochMs?.let { it - System.currentTimeMillis() } ?: 0L
                startRateLimitCooldown(
                    seconds = secs,
                    limit = err.limit,
                    retryAtEpochMs = err.retryAtEpochMs ?: 0L,
                    serverOffsetMs = serverOffset,
                    cooldownCategory = err.cooldownCategory ?: "account",
                    email = normalizedEmail,
                    errorMessage = err.message
                )
                updateState { copy(isResendingOtp = false, isLoading = false, errorMessage = err.message) }
            }
            return
        }
        if (err is RecoveryHttpException && err.statusCode == 503) {
            val secs = (err.retryAfterSeconds ?: 5L).toInt().coerceAtLeast(1)
            startRateLimitCooldown(
                seconds = secs,
                cooldownCategory = err.cooldownCategory ?: "capacity",
                email = normalizedEmail,
                errorMessage = err.message
            )
            updateState { copy(isResendingOtp = false, errorMessage = err.message, isEmailServiceUnavailable = false) }
            return
        }
        if (err.message?.contains("Unable to connect to guardian servers", ignoreCase = true) != true) {
            syncRateLimitFromClient()
        }
        val msg = err.message ?: ""
        val isUnavailable = msg.contains("501") ||
            msg.contains("not implemented", ignoreCase = true) ||
            msg.contains("not configured", ignoreCase = true) ||
            msg.contains("unavailable", ignoreCase = true) ||
            msg.contains("SMTP", ignoreCase = true)
        updateState {
            copy(
                isResendingOtp = false,
                        errorMessage = if (isUnavailable) {
                            "Email delivery service is currently unavailable on this server."
                        } else {
                            err.message ?: "Failed to resend verification code."
                        },
                        isEmailServiceUnavailable = isUnavailable
                    )
                }
        sendEffect(
            AuthUiEffect.ShowToast(
                if (isUnavailable) "Email delivery service unavailable" else (err.message ?: "Failed to resend verification code"),
                isSuccess = false
            )
        )
    }

    private fun generatePairing() {
        updateState { copy(isLoading = true) }
        viewModelScope.launch {
            val result = generatePairingCodeUseCase()
            result.onSuccess { code ->
                updateState { copy(isLoading = false, pairingCode = code) }
            }.onFailure {
                updateState { copy(isLoading = false) }
                sendEffect(AuthUiEffect.ShowToast("Failed to generate pairing code", isSuccess = false))
            }
        }
    }

    private fun logout() {
        viewModelScope.launch {
            authenticateParentUseCase.logout()
            updateState { copy(currentAccount = null) }
            sendEffect(AuthUiEffect.NavigateToLogin)
        }
    }
}

object AuthViewModelFactory {
    fun create(
        authRepository: IAuthRepository = LocalAuthRepository(ParentalDatabase.getInstance()),
        childDeviceRepository: IChildDeviceRepository = LocalChildDeviceRepository(ParentalDatabase.getInstance()),
        emailContinuation: EmailSignInContinuation = EmailSignInContinuation()
    ): AuthViewModel {
        return AuthViewModel(
            authenticateParentUseCase = AuthenticateParentUseCase(authRepository),
            verifyEmailOtpUseCase = VerifyEmailOtpUseCase(authRepository),
            generatePairingCodeUseCase = GeneratePairingCodeUseCase(childDeviceRepository),
            authRepository = authRepository,
            emailContinuation = emailContinuation
        )
    }
}
