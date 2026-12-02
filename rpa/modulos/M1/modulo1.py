import os
from requests import get
from dotenv import load_dotenv

load_dotenv()

BASE_URL = os.getenv("BASE_URL")
AUTH_TOKEN = os.getenv("AUTH_TOKEN")

def test_connection():
    headers = {"Authorization": f"Bearer {AUTH_TOKEN}"}
    try:
        response = get(f"{BASE_URL}", headers=headers)
        print(f"Status Code: {response.status_code}")
        print(response.json())
    except Exception as e:
        print(f"Erro: {e}")

if __name__ == "__main__":
    test_connection()