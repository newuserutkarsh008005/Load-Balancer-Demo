
from locust import HttpUser, task, between
import uuid

class IITMAIChatUser(HttpUser):

    # Actual backend API gateway
    host = "https://load-balancer-demo-five.vercel.app"

    wait_time = between(3, 6)

    def on_start(self):
        # Each simulated student gets one persistent session
        self.session_id = str(uuid.uuid4())

        self.questions = [
            "Explain Newton's laws of motion.",
            "What is artificial intelligence?",
            "Explain normalization in DBMS.",
            "What is machine learning?",
            "Explain photosynthesis."
        ]

        self.question_index = 0

    @task
    def chat_with_ai(self):

        message = self.questions[
            self.question_index % len(self.questions)
        ]

        self.question_index += 1

        payload = {
            "sessionId": self.session_id,
            "message": message,
            "mode": "LEARN",
            "courseCode": "BSCCS2003",
            "weekNumber": 2
        }

        with self.client.post(
            "/api/v1/tutor/chat",
            json=payload,
            name="AI Chat - Send Message",
            catch_response=True,
            timeout=120
        ) as response:

            if response.status_code >= 400:
                response.failure(
                    f"HTTP {response.status_code}: "
                    f"{response.text[:200]}"
                )
                return

            try:
                result = response.json()

                if result.get("success") is False:
                    error = result.get("error", {})
                    response.failure(
                        error.get("message", "AI request failed")
                    )
                else:
                    response.success()

            except ValueError:
                response.failure("Response was not valid JSON")
